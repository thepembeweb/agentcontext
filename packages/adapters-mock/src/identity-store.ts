import type { Session, User } from "@agentcontext/domain";
import type { AuthenticatedSessionRepository, PasswordRotationRepository } from "@agentcontext/ports";
import { InMemoryAccountRepository } from "./accounts";
import { IdentityState } from "./identity-state";
import { InMemorySessionRepository, sessionIsUnique, validateNewSession } from "./sessions";
import { InMemoryAuditEventRepository } from "./audit";

export class InMemoryIdentityStore implements PasswordRotationRepository, AuthenticatedSessionRepository {
  protected readonly state = new IdentityState();
  readonly accounts = new InMemoryAccountRepository(this.state);
  readonly sessions = new InMemorySessionRepository(this.state);
  readonly audit = new InMemoryAuditEventRepository(this.state);

  async createAuthenticatedSession(userId: string, credentialVersion: number, session: Session, previousSessionId: string | null, now: Date): Promise<User | null> {
    return this.state.write(async () => {
    if (!Number.isFinite(now.getTime())) throw new Error("Invalid session timestamp");
    validateNewSession(session);
    if (session.userId !== userId || session.credentialVersion !== credentialVersion ||
        session.createdAt !== now.toISOString() || session.lastActivityAt !== now.toISOString()) {
      throw new Error("Session does not match authenticated account");
    }
    const account = this.state.accounts.get(userId);
    if (!account || (account.user.status !== "active" && account.user.status !== "invited") ||
        account.credential.credentialVersion !== credentialVersion || !sessionIsUnique(this.state, session)) return null;
    const previous = previousSessionId ? this.state.sessions.get(previousSessionId) : undefined;
    if (previous && previous.revokedAt === null && Date.parse(previous.createdAt) > now.getTime()) {
      throw new RangeError("Rotation predates the previous session");
    }
    const timestamp = now.toISOString();
    const lastLoginAt = account.user.lastLoginAt;
    const user = { ...account.user, lastLoginAt: lastLoginAt && Date.parse(lastLoginAt) > now.getTime() ? lastLoginAt : timestamp };
    if (user.lastLoginAt !== lastLoginAt) {
      await this.state.persistAccount({ user, credential: account.credential });
      this.state.accounts.set(userId, { user, credential: account.credential });
    }
    if (previous && previous.revokedAt === null) previous.revokedAt = timestamp;
    this.state.sessions.set(session.id, { ...session });
    return { ...user };
    });
  }

  async rotatePassword(userId: string, currentSessionId: string, expectedVersion: number, passwordHash: string, replacement: Session, now: Date): Promise<boolean> {
    return this.state.write(async () => {
    if (!passwordHash || !Number.isFinite(now.getTime()) || !Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 1 || expectedVersion >= Number.MAX_SAFE_INTEGER) throw new Error("Invalid password rotation");
    validateNewSession(replacement);
    const timestamp = now.toISOString();
    if (replacement.userId !== userId || replacement.credentialVersion !== expectedVersion + 1 ||
        replacement.createdAt !== timestamp || replacement.lastActivityAt !== timestamp) {
      throw new Error("Replacement session does not match password rotation");
    }
    const account = this.state.accounts.get(userId);
    const currentSession = this.state.sessions.get(currentSessionId);
    if (!account || (account.user.status !== "active" && account.user.status !== "invited") ||
        account.credential.credentialVersion !== expectedVersion ||
        !currentSession || currentSession.userId !== userId || currentSession.credentialVersion !== expectedVersion ||
        currentSession.revokedAt !== null || Date.parse(currentSession.createdAt) > now.getTime() ||
        Date.parse(currentSession.expiresAt) <= now.getTime() || !sessionIsUnique(this.state, replacement)) return false;
    const oldSessions = [...this.state.sessions.values()].filter((session) => session.userId === userId && session.revokedAt === null);
    if (oldSessions.some((session) => Date.parse(session.createdAt) > now.getTime())) {
      throw new RangeError("Rotation predates an existing session");
    }
    const user = {
      ...account.user,
      mustChangePassword: false,
      status: account.user.status === "invited" ? "active" as const : account.user.status,
      updatedAt: timestamp
    };
    const credential = {
      userId, passwordHash, passwordChangedAt: timestamp, credentialVersion: expectedVersion + 1
    };
    await this.state.persistAccount({ user, credential });
    this.state.accounts.set(userId, { user, credential });
    this.state.accessRevision += 1;
    for (const session of oldSessions) session.revokedAt = timestamp;
    this.state.sessions.set(replacement.id, { ...replacement });
    return true;
    });
  }
}
