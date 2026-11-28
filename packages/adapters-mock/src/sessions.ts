import type { Session } from "@agentcontext/domain";
import type { SessionRepository } from "@agentcontext/ports";
import { IdentityState } from "./identity-state";

function milliseconds(date: Date): number {
  const value = date.getTime();
  if (!Number.isFinite(value)) throw new RangeError("Invalid session timestamp");
  return value;
}

function active(session: Session, now: number): boolean {
  return session.revokedAt === null &&
    Date.parse(session.createdAt) <= now && now < Date.parse(session.expiresAt);
}

export function validateNewSession(session: Session): void {
  const created = milliseconds(new Date(session.createdAt));
  const expires = milliseconds(new Date(session.expiresAt));
  const activity = milliseconds(new Date(session.lastActivityAt));
  if (!session.id || !session.userId || !session.secretHash || !session.csrfSecretHash ||
      !Number.isSafeInteger(session.credentialVersion) || session.credentialVersion < 1 || expires <= created ||
      activity < created || activity >= expires || session.revokedAt !== null) {
    throw new Error("Invalid new session");
  }
}

export function sessionIsUnique(state: IdentityState, session: Session): boolean {
  return !state.sessions.has(session.id) &&
    ![...state.sessions.values()].some((existing) => existing.secretHash === session.secretHash);
}

export class InMemorySessionRepository implements SessionRepository {
  constructor(private readonly state = new IdentityState()) {}

  async create(session: Session): Promise<boolean> {
    return this.state.write(() => {
    validateNewSession(session);
    if (!sessionIsUnique(this.state, session)) return false;
    this.state.sessions.set(session.id, { ...session });
    return true;
    });
  }

  currentUser(expected: Session, now: Date) {
    const session = this.state.sessions.get(expected.id);
    const account = this.state.accounts.get(expected.userId);
    if (!session || !account || session.userId !== expected.userId || session.secretHash !== expected.secretHash ||
        session.credentialVersion !== expected.credentialVersion || account.credential.credentialVersion !== session.credentialVersion ||
        !active(session, milliseconds(now))) return null;
    return { ...account.user };
  }

  async findActiveBySecretHash(secretHash: string, now: Date): Promise<Session | null> {
    const timestamp = milliseconds(now);
    const session = [...this.state.sessions.values()].find((item) => item.secretHash === secretHash && active(item, timestamp));
    return session ? { ...session } : null;
  }

  async touch(id: string, now: Date): Promise<Session | null> {
    return this.state.write(() => {
    const timestamp = milliseconds(now);
    const session = this.state.sessions.get(id);
    if (!session || !active(session, timestamp)) return null;
    if (timestamp > Date.parse(session.lastActivityAt)) session.lastActivityAt = now.toISOString();
    return { ...session };
    });
  }

  async revoke(id: string, now: Date): Promise<boolean> {
    return this.state.write(() => {
    const timestamp = milliseconds(now);
    const session = this.state.sessions.get(id);
    if (!session || session.revokedAt !== null) return false;
    if (timestamp < Date.parse(session.createdAt)) throw new RangeError("Revocation predates session creation");
    session.revokedAt = now.toISOString();
    return true;
    });
  }

  async revokeForUser(userId: string, now: Date): Promise<number> {
    return this.state.write(() => {
    const timestamp = milliseconds(now);
    const sessions = [...this.state.sessions.values()].filter((session) => session.userId === userId && session.revokedAt === null);
    if (sessions.some((session) => timestamp < Date.parse(session.createdAt))) {
      throw new RangeError("Revocation predates session creation");
    }
    for (const session of sessions) session.revokedAt = now.toISOString();
    return sessions.length;
    });
  }
}
