import type { Session, User } from "@agentcontext/domain";
import type {
  AccountRecord, AccountRepository, AuthenticatedSessionRepository, Clock, IdGenerator, LoginThrottle,
  PasswordHasher, PasswordRotationRepository, SessionRepository, SessionTokenProvider
} from "@agentcontext/ports";
import type { AuditService } from "./audit";

export class AuthenticationError extends Error {
  constructor() { super("Invalid credentials or session"); }
}
export class LoginThrottledError extends Error {
  constructor() { super("Too many login attempts"); }
}
export class CsrfError extends Error {
  constructor() { super("Invalid CSRF token"); }
}
export class PasswordPolicyError extends Error {
  constructor() { super("Password must contain 12 to 128 characters and differ from the current password"); }
}
export interface AuthenticatedSession {
  user: User;
  token: string;
  csrfToken: string;
  expiresAt: string;
}

export interface AuthenticationDependencies {
  organisationId: string;
  generationCurrent?: () => boolean;
  dummyPasswordHash: string;
  accounts: AccountRepository;
  sessions: SessionRepository;
  sessionCreation: AuthenticatedSessionRepository;
  passwordRotation: PasswordRotationRepository;
  hasher: PasswordHasher;
  tokens: SessionTokenProvider;
  throttle: LoginThrottle;
  audit: AuditService;
  clock: Clock;
  ids: IdGenerator;
}

function eligible(user: User, organisationId: string): boolean {
  return user.organisationId === organisationId &&
    (user.status === "active" || (user.status === "invited" && user.mustChangePassword));
}

export class AuthenticationService {
  constructor(private readonly deps: AuthenticationDependencies) {}

  async login(email: string, password: string, clientKey: string, requestId: string, previousToken?: string): Promise<AuthenticatedSession> {
    const normalisedEmail = email.trim().toLowerCase();
    const clientThrottleKey = `client:${clientKey}`;
    const accountThrottleKey = `account:${normalisedEmail}`;
    if (!clientKey || !normalisedEmail) throw new AuthenticationError();
    if (!await this.deps.throttle.consume(clientThrottleKey, this.deps.clock.now()) ||
        !await this.deps.throttle.consume(accountThrottleKey, this.deps.clock.now())) {
      await this.auditLogin(null, "failure", requestId);
      throw new LoginThrottledError();
    }
    const account = await this.deps.accounts.findByEmail(normalisedEmail);
    const passwordMatches = await this.deps.hasher.verify(password, account?.credential.passwordHash ?? this.deps.dummyPasswordHash);
    if (!account || !passwordMatches || !eligible(account.user, this.deps.organisationId)) {
      await this.auditLogin(null, "failure", requestId);
      throw new AuthenticationError();
    }
    const previous = previousToken ? await this.lookupSession(previousToken) : null;
    const now = this.deps.clock.now();
    const bundle = await this.prepareSession(account.user.id, account.credential.credentialVersion, now);
    const user = await this.deps.sessionCreation.createAuthenticatedSession(
      account.user.id, account.credential.credentialVersion, bundle.session, previous?.id ?? null, now
    );
    if (!user) throw new AuthenticationError();
    await this.deps.throttle.clear(clientThrottleKey);
    await this.deps.throttle.clear(accountThrottleKey);
    await this.auditLogin(account.user.id, "success", requestId);
    return { user, token: bundle.token, csrfToken: bundle.csrfToken, expiresAt: bundle.session.expiresAt };
  }

  async authenticate(token: string): Promise<User> {
    const { account, session } = await this.requireSession(token);
    await this.touchSession(session);
    return account.user;
  }

  async observationSession(token: string) {
    const { account, session } = await this.requireSession(token);
    return this.guardedSession(account.user, session);
  }

  async mutationSession(token: string, csrfToken: string) {
    const { account, session } = await this.requireSession(token);
    await this.requireCsrf(session, csrfToken);
    await this.touchSession(session);
    return this.guardedSession(account.user, session);
  }

  private guardedSession(user: User, session: Session) {
    const current = (commitTime?: number) => {
      const now = commitTime === undefined ? this.deps.clock.now() : new Date(commitTime);
      const accountUser = this.deps.sessions.currentUser?.(session, now);
      return !!accountUser && accountUser.id === user.id && eligible(accountUser, this.deps.organisationId) &&
        (this.deps.generationCurrent?.() ?? true);
    };
    return { user, current, sessionId: session.id };
  }

  async authenticateMutation(token: string, csrfToken: string): Promise<User> {
    const { account, session } = await this.requireSession(token);
    await this.requireCsrf(session, csrfToken);
    await this.touchSession(session);
    return account.user;
  }

  async logout(token: string, csrfToken: string, requestId: string): Promise<void> {
    const { account, session } = await this.requireSession(token);
    await this.requireCsrf(session, csrfToken);
    await this.touchSession(session);
    if (!await this.deps.sessions.revoke(session.id, this.deps.clock.now())) throw new AuthenticationError();
    await this.deps.audit.record({
      organisationId: this.deps.organisationId, workspaceId: null, actorId: account.user.id,
      action: "logout", resourceType: "session", resourceId: session.id, outcome: "success", requestId
    });
  }

  async changePassword(token: string, csrfToken: string, currentPassword: string, newPassword: string, requestId: string): Promise<AuthenticatedSession> {
    if (newPassword.length < 12 || newPassword.length > 128 || newPassword === currentPassword) throw new PasswordPolicyError();
    const { account, session } = await this.requireSession(token);
    await this.requireCsrf(session, csrfToken);
    if (!await this.deps.hasher.verify(currentPassword, account.credential.passwordHash)) throw new AuthenticationError();
    await this.touchSession(session);
    const passwordHash = await this.deps.hasher.hash(newPassword);
    const now = this.deps.clock.now();
    const bundle = await this.prepareSession(account.user.id, account.credential.credentialVersion + 1, now);
    if (!await this.deps.passwordRotation.rotatePassword(
      account.user.id, session.id, account.credential.credentialVersion, passwordHash, bundle.session, now
    )) throw new AuthenticationError();
    const updated = await this.deps.accounts.findById(account.user.id);
    if (!updated) throw new Error("Rotated account no longer exists");
    await this.deps.audit.record({
      organisationId: this.deps.organisationId, workspaceId: null, actorId: updated.user.id,
      action: "password:change", resourceType: "user", resourceId: updated.user.id, outcome: "success", requestId
    });
    return { user: updated.user, token: bundle.token, csrfToken: bundle.csrfToken, expiresAt: bundle.session.expiresAt };
  }

  private async lookupSession(token: string): Promise<Session | null> {
    if (!token || token.length > 512) return null;
    return this.deps.sessions.findActiveBySecretHash(await this.deps.tokens.hash(token), this.deps.clock.now());
  }

  private async requireSession(token: string): Promise<{ account: AccountRecord; session: Session }> {
    const session = await this.lookupSession(token);
    const account = session ? await this.deps.accounts.findById(session.userId) : null;
    if (!session || !account || !eligible(account.user, this.deps.organisationId) ||
        account.credential.credentialVersion !== session.credentialVersion) throw new AuthenticationError();
    return { account, session };
  }

  private async requireCsrf(session: Session, csrfToken: string): Promise<void> {
    if (!csrfToken || csrfToken.length > 512 || !await this.deps.tokens.verify(csrfToken, session.csrfSecretHash)) {
      throw new CsrfError();
    }
  }

  private async touchSession(session: Session): Promise<void> {
    if (!await this.deps.sessions.touch(session.id, this.deps.clock.now())) throw new AuthenticationError();
  }

  private async prepareSession(userId: string, version: number, now: Date) {
    const secret = await this.deps.tokens.issue();
    const csrf = await this.deps.tokens.issue();
    const createdAt = now.toISOString();
    const session: Session = {
      id: this.deps.ids.next("session"), userId, secretHash: secret.tokenHash, csrfSecretHash: csrf.tokenHash,
      credentialVersion: version, createdAt, expiresAt: new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString(),
      lastActivityAt: createdAt, revokedAt: null
    };
    return { session, token: secret.token, csrfToken: csrf.token };
  }

  private async auditLogin(actorId: string | null, outcome: "success" | "failure", requestId: string): Promise<void> {
    await this.deps.audit.record({
      organisationId: this.deps.organisationId, workspaceId: null, actorId,
      action: "login", resourceType: "authentication", resourceId: null, outcome, requestId
    });
  }
}
