import { describe, expect, it, vi } from "vitest";
import {
  InMemoryAuditEventRepository, InMemoryIdentityStore, InMemoryLoginThrottle, SequentialIdGenerator
} from "@agentcontext/adapters-mock";
import type { AccountRecord, PasswordHasher, SessionTokenProvider } from "@agentcontext/ports";
import { AuditService } from "./audit";
import { AuthenticationError, AuthenticationService, CsrfError, LoginThrottledError, PasswordPolicyError } from "./authentication";

const start = "2026-01-01T00:00:00.000Z";
const syntheticPassword = "synthetic-old-password";
const account: AccountRecord = {
  user: {
    id: "user", organisationId: "org", organisationRole: "organisation-member", email: "user@example.test",
    displayName: "User", status: "invited", mustChangePassword: true, createdAt: start, updatedAt: start, lastLoginAt: null
  },
  credential: { userId: "user", passwordHash: `test-hash:${syntheticPassword}`, passwordChangedAt: start, credentialVersion: 1 }
};

async function setup(record: AccountRecord = account) {
  const identity = new InMemoryIdentityStore();
  await identity.accounts.create(record);
  const events = new InMemoryAuditEventRepository();
  const ids = new SequentialIdGenerator();
  let timestamp = start;
  const clock = { now: () => new Date(timestamp) };
  const hasher: PasswordHasher = {
    hash: async (password) => `test-hash:${password}`,
    verify: async (password, hash) => hash === `test-hash:${password}`
  };
  let sequence = 0;
  const tokens: SessionTokenProvider = {
    issue: async () => {
      sequence += 1;
      const token = `synthetic-token-${sequence}`;
      return { token, tokenHash: `test-hash:${token}` };
    },
    hash: async (token) => `test-hash:${token}`,
    verify: async (token, hash) => hash === `test-hash:${token}`
  };
  const service = new AuthenticationService({
    organisationId: "org", dummyPasswordHash: "test-hash:dummy", accounts: identity.accounts, sessions: identity.sessions,
    sessionCreation: identity, passwordRotation: identity, hasher, tokens, throttle: new InMemoryLoginThrottle(),
    audit: new AuditService(events, clock, ids), clock, ids
  });
  return { service, identity, events, hasher, setTime: (value: string) => { timestamp = value; } };
}

describe("authentication service", () => {
  it("uses generic failures and verifies a dummy hash for unknown accounts", async () => {
    const { service, hasher } = await setup();
    const verify = vi.spyOn(hasher, "verify");
    await expect(service.login("missing@example.test", "wrong", "client", "req-1")).rejects.toBeInstanceOf(AuthenticationError);
    expect(verify).toHaveBeenCalledWith("wrong", "test-hash:dummy");
    await expect(service.login("user@example.test", "wrong", "client", "req-2")).rejects.toBeInstanceOf(AuthenticationError);
    await expect(service.authenticate("invalid")).rejects.toBeInstanceOf(AuthenticationError);
  });

  it("rejects suspended accounts and throttles repeated attempts", async () => {
    const { service } = await setup({ ...account, user: { ...account.user, status: "suspended" } });
    for (let i = 0; i < 5; i += 1) {
      await expect(service.login(account.user.email, syntheticPassword, "client", `req-${i}`)).rejects.toBeInstanceOf(AuthenticationError);
    }
    await expect(service.login(account.user.email, syntheticPassword, "client", "req-6")).rejects.toBeInstanceOf(LoginThrottledError);
  });

  it("allows repeated successful logins but limits failures against an account across clients", async () => {
    const { service } = await setup();
    for (let i = 0; i < 6; i += 1) {
      await expect(service.login(account.user.email, syntheticPassword, "client", `success-${i}`)).resolves.toBeDefined();
    }
    for (let i = 0; i < 5; i += 1) {
      await expect(service.login(account.user.email, "wrong", `client-${i}`, `failure-${i}`)).rejects.toBeInstanceOf(AuthenticationError);
    }
    await expect(service.login(account.user.email, syntheticPassword, "different-client", "locked"))
      .rejects.toBeInstanceOf(LoginThrottledError);
  });

  it("expires and revokes sessions and requires a CSRF token for logout", async () => {
    const { service, setTime } = await setup();
    const login = await service.login(" USER@EXAMPLE.TEST ", syntheticPassword, "client", "req-1");
    expect((await service.authenticate(login.token)).id).toBe("user");
    await expect(service.logout(login.token, "forged", "req-2")).rejects.toBeInstanceOf(CsrfError);
    await service.logout(login.token, login.csrfToken, "req-3");
    await expect(service.authenticate(login.token)).rejects.toBeInstanceOf(AuthenticationError);
    const next = await service.login(account.user.email, syntheticPassword, "client", "req-4");
    setTime("2026-01-01T08:00:00.000Z");
    await expect(service.authenticate(next.token)).rejects.toBeInstanceOf(AuthenticationError);
  });

  it("rotates the previous session on login", async () => {
    const { service } = await setup();
    const first = await service.login(account.user.email, syntheticPassword, "client", "req-1");
    const second = await service.login(account.user.email, syntheticPassword, "client", "req-2", first.token);
    await expect(service.authenticate(first.token)).rejects.toBeInstanceOf(AuthenticationError);
    expect((await service.authenticate(second.token)).id).toBe("user");
  });

  it("records successful logins and authenticated activity without advancing on invalid credentials or CSRF", async () => {
    const { service, identity, setTime } = await setup();
    setTime("2026-01-01T00:01:00.000Z");
    await expect(service.login(account.user.email, "wrong", "client", "failed")).rejects.toBeInstanceOf(AuthenticationError);
    expect((await identity.accounts.findById("user"))?.user.lastLoginAt).toBeNull();
    const login = await service.login(account.user.email, syntheticPassword, "client", "success");
    expect(login.user.lastLoginAt).toBe("2026-01-01T00:01:00.000Z");
    expect((await identity.accounts.findById("user"))?.user.lastLoginAt).toBe(login.user.lastLoginAt);
    const sessionHash = `test-hash:${login.token}`;
    setTime("2026-01-01T00:02:00.000Z");
    await expect(service.authenticateMutation(login.token, "forged")).rejects.toBeInstanceOf(CsrfError);
    expect((await identity.sessions.findActiveBySecretHash(sessionHash, new Date("2026-01-01T00:02:00.000Z")))?.lastActivityAt)
      .toBe("2026-01-01T00:01:00.000Z");
    await service.authenticate(login.token);
    expect((await identity.sessions.findActiveBySecretHash(sessionHash, new Date("2026-01-01T00:02:00.000Z")))?.lastActivityAt)
      .toBe("2026-01-01T00:02:00.000Z");
    setTime("2026-01-01T00:03:00.000Z");
    await service.authenticateMutation(login.token, login.csrfToken);
    setTime("2026-01-01T00:02:00.000Z");
    await service.authenticate(login.token);
    expect((await identity.sessions.findActiveBySecretHash(sessionHash, new Date("2026-01-01T00:03:00.000Z")))?.lastActivityAt)
      .toBe("2026-01-01T00:03:00.000Z");
    setTime("2026-01-01T00:04:00.000Z");
    const next = await service.login(account.user.email, syntheticPassword, "client", "later");
    setTime("2026-01-01T00:03:00.000Z");
    const earlier = await service.login(account.user.email, syntheticPassword, "client", "clock-regressed");
    expect(earlier.user.lastLoginAt).toBe(next.user.lastLoginAt);
    expect(next.user.lastLoginAt).toBe("2026-01-01T00:04:00.000Z");
  });

  it("replaces a temporary password, rotates sessions and excludes secrets from audit", async () => {
    const { service, events } = await setup();
    const first = await service.login(account.user.email, syntheticPassword, "client", "req-1");
    await expect(service.changePassword(first.token, first.csrfToken, syntheticPassword, "short", "req-2")).rejects.toBeInstanceOf(PasswordPolicyError);
    await expect(service.changePassword(first.token, "forged", syntheticPassword, "synthetic-new-password", "req-3")).rejects.toBeInstanceOf(CsrfError);
    const replacement = await service.changePassword(first.token, first.csrfToken, syntheticPassword, "synthetic-new-password", "req-4");
    expect(replacement.user).toMatchObject({ status: "active", mustChangePassword: false });
    await expect(service.authenticate(first.token)).rejects.toBeInstanceOf(AuthenticationError);
    expect((await service.authenticate(replacement.token)).id).toBe("user");
    await expect(service.login(account.user.email, syntheticPassword, "client", "req-5")).rejects.toBeInstanceOf(AuthenticationError);
    const logs = JSON.stringify(await events.listByOrganisation("org"));
    for (const secret of [syntheticPassword, "synthetic-new-password", first.token, first.csrfToken, replacement.token]) {
      expect(logs).not.toContain(secret);
    }
  });
});
