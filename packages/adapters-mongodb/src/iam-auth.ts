import type { AuditEvent, Session, User } from "@agentcontext/domain";
import type { AccountRepository, AuthenticatedSessionRepository, LoginThrottle, PasswordRotationRepository, SessionRepository } from "@agentcontext/ports";
import { appendAudit } from "./records";
import { eligible, IamState, liveAt, type ChangeScope } from "./iam-state";
import { fingerprint } from "./schema";
import { fail, classify } from "./errors";
import type { MongoInfrastructure } from "./connection";

export class IamAuthentication {
  deadline = Infinity;
  observedSession: Session | null = null;
  private observedUser: User | null = null;
  private securityChange: ChangeScope | undefined;
  constructor(readonly state: IamState,private readonly observeSessionActivity = false) {}
  readonly accounts: AccountRepository = {
    create: async account => {
      if (await this.state.account({ id: account.user.id }) || await this.state.account({ email: account.user.email })) return false;
      await this.state.insertAccount(account);
      return true;
    },
    findByEmail: email => this.state.account({ email: email.trim().toLowerCase() }),
    findById: async id => {
      const account = await this.state.account({ id });
      if (this.observedSession?.userId === id) this.observedUser = account?.user ?? null;
      return account;
    },
    listUsersByOrganisation: async org => org !== this.state.organisationId ? [] :
      (await this.state.list("iam_accounts",{})).map(({ schemaVersion: _v,...user }) => user)
  };
  readonly sessions: SessionRepository = {
    currentUser: (session,now) => !this.state.tx.signal.aborted && this.observedSession?.id === session.id &&
      now.getTime() < this.deadline ? this.observedUser : null,
    create: async session => {
      if (await this.state.one("iam_sessions",{ $or: [{ id: session.id },{ secretHash: session.secretHash }] })) return false;
      await this.state.insertSession(session);
      return true;
    },
    findActiveBySecretHash: async (secretHash,now) => {
      const session = await this.state.session({ secretHash },now);
      this.observedSession = session;
      if (session) this.deadline = Math.min(this.deadline,Date.parse(session.expiresAt));
      return session;
    },
    touch: async (id,now) => {
      const session = await this.state.session({ id },now);
      if (!session) return null;
      if (!this.observeSessionActivity && session.lastActivityAt < now.toISOString()) {
        await this.state.tx.collection("iam_sessions").updateOne({ organisationId: this.state.organisationId,id,...liveAt(now) },
          { $set: { lastActivityAt: now.toISOString() } });
        session.lastActivityAt = now.toISOString();
      }
      return session;
    },
    revoke: async (id,now) => {
      const session = await this.state.session({ id },now);
      if (!session) return false;
      await this.state.tx.collection("iam_sessions").updateOne({ organisationId: this.state.organisationId,id,revokedAt: null },
        { $set: { revokedAt: now.toISOString() } });
      this.securityChange = { principalId: session.userId, sessionId: id, resourceId: id, resourceType: "session" };
      return true;
    },
    revokeForUser: (id,now) => this.state.revokeAll(id,now)
  };
  readonly issuance: AuthenticatedSessionRepository = {
    createAuthenticatedSession: async (id,version,session,previous,now) => {
      const account = await this.accounts.findById(id);
      if (!account || !eligible(account.user) || account.credential.credentialVersion !== version ||
          session.userId !== id || session.credentialVersion !== version) return null;
      if (previous) await this.sessions.revoke(previous,now);
      await this.state.insertSession(session);
      const timestamp = now.toISOString();
      const user: User = { ...account.user, lastLoginAt: account.user.lastLoginAt && account.user.lastLoginAt > timestamp
        ? account.user.lastLoginAt : timestamp };
      await this.state.tx.collection("iam_accounts").updateOne({ organisationId: this.state.organisationId,id },
        { $set: { lastLoginAt: user.lastLoginAt } });
      return user;
    }
  };
  readonly rotation: PasswordRotationRepository = {
    rotatePassword: async (id,sessionId,version,hash,replacement,now) => {
      const active = await this.state.session({ id: sessionId,userId: id,credentialVersion: version },now);
      const account = await this.accounts.findById(id);
      if (!active || !account || !eligible(account.user) || account.credential.credentialVersion !== version ||
          replacement.userId !== id || replacement.credentialVersion !== version+1) return false;
      await this.state.credential(id,hash,now,version);
      await this.state.revokeAll(id,now);
      await this.state.insertSession(replacement);
      await this.state.tx.collection("iam_accounts").updateOne({ organisationId: this.state.organisationId,id },
        { $set: { mustChangePassword: false,status: "active",updatedAt: now.toISOString() } });
      this.securityChange = { principalId: id };
      return true;
    }
  };
  async audit(event: AuditEvent) {
    if (event.organisationId !== this.state.organisationId) fail("invalid_input");
    await appendAudit(this.state.tx,event);
    if (this.securityChange) {
      await this.state.change(event,this.securityChange);
      this.securityChange = undefined;
    }
  }
}

export function loginThrottle(runtime: MongoInfrastructure, organisationId: string): LoginThrottle {
  async function update(key: string, now: Date | null) {
    if (!key) fail("invalid_input");
    const hash = fingerprint(key), bucket = hash.slice(0,3);
    const run = () => runtime.transaction("iam-login-throttle",async tx => {
      const state = new IamState(tx,organisationId);
      const record = await state.one("iam_throttle",{ bucket });
      const timestamp = now?.getTime();
      const entries = (record?.entries ?? []).filter(e => timestamp === undefined ? e.key !== hash : timestamp < e.start + 900000);
      if (timestamp !== undefined) {
        const entry = entries.find(e => e.key === hash);
        if (entry) {
          if (timestamp < entry.start || entry.attempts >= 5) return false;
          entry.attempts++;
        } else {
          if (entries.length >= 32) return false;
          entries.push({ key: hash, start: timestamp, attempts: 1 });
        }
      }
      if (record) {
        const filter = { organisationId,bucket };
        if (entries.length) await tx.collection("iam_throttle").updateOne(filter,{ $set: { entries } });
        else await tx.collection("iam_throttle").deleteOne(filter);
      } else if (entries.length) await state.insert("iam_throttle",{ schemaVersion: 1, organisationId,bucket,entries });
      return true;
    });
    try { return await run(); } catch (e) { if (classify(e).code !== "duplicate") throw e; return run(); }
  }
  return { consume: (key,now) => update(key,now), clear: async key => { await update(key,null); } };
}

export async function clearThrottle(state: IamState,key: string) {
  const hash = fingerprint(key), bucket = hash.slice(0,3);
  const record = await state.one("iam_throttle",{ bucket });
  if (!record) return;
  const entries = record.entries.filter(entry => entry.key !== hash);
  const filter = { organisationId: state.organisationId,bucket };
  if (entries.length) await state.tx.collection("iam_throttle").updateOne(filter,{ $set: { entries } });
  else await state.tx.collection("iam_throttle").deleteOne(filter);
}
