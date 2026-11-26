import { describe, expect, it } from "vitest";
import {
  DeterministicClock, InMemoryAuditEventRepository, InMemoryIdentityStore, InMemoryLoginThrottle, SequentialIdGenerator
} from "@agentcontext/adapters-mock";
import { AuditService, AuthenticationError, AuthenticationService } from "@agentcontext/application";
import { responseCookies } from "@agentcontext/transport";
import { CryptoSessionTokenProvider, ScryptPasswordHasher } from "./security";

describe("server authentication primitives", () => {
  it("adds Secure to HTTPS session and CSRF cookies, including cleared cookies", () => {
    const issued = responseCookies({ sessionToken: "synthetic-token", csrfToken: "synthetic-csrf" }, true, true);
    const cleared = responseCookies({ clear: true }, true, true);
    for (const cookie of [...issued, ...cleared]) {
      expect(cookie).toContain("Secure");
      expect(cookie).toContain("SameSite=Strict");
    }
    expect(issued[0]).toContain("HttpOnly");
    expect(issued[1]).not.toContain("HttpOnly");
    expect(cleared[0]).toContain("HttpOnly");
  });

  it("uses salted scrypt hashes and verifies synthetic passwords", async () => {
    const hasher = new ScryptPasswordHasher();
    const first = await hasher.hash("synthetic-demo-password");
    const second = await hasher.hash("synthetic-demo-password");
    expect(first).not.toBe(second);
    expect(first).not.toContain("synthetic-demo-password");
    expect(await hasher.verify("synthetic-demo-password", first)).toBe(true);
    expect(await hasher.verify("incorrect", first)).toBe(false);
    expect(await hasher.verify("synthetic-demo-password", first.replace("32768", "1"))).toBe(false);
    expect(await hasher.verify("synthetic-demo-password", "not-a-hash")).toBe(false);
  }, 20000);

  it("generates distinct opaque tokens and retains only their hashes", async () => {
    const provider = new CryptoSessionTokenProvider();
    const first = await provider.issue();
    const second = await provider.issue();
    expect(first.token).not.toBe(second.token);
    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.tokenHash).not.toBe(first.token);
    expect(await provider.hash(first.token)).toBe(first.tokenHash);
    expect(await provider.hash(second.token)).not.toBe(first.tokenHash);
    expect(await provider.verify(first.token, first.tokenHash)).toBe(true);
    expect(await provider.verify(second.token, first.tokenHash)).toBe(false);
    expect(await provider.verify(first.token, "invalid")).toBe(false);
  });

  it("authenticates and rotates credentials with the real server crypto adapters", async () => {
    const hasher = new ScryptPasswordHasher();
    const store = new InMemoryIdentityStore();
    const clock = new DeterministicClock();
    const ids = new SequentialIdGenerator();
    const auditRepository = new InMemoryAuditEventRepository();
    const timestamp = clock.now().toISOString();
    await store.accounts.create({
      user: {
        id: "user", organisationId: "org", organisationRole: "organisation-member", email: "user@example.test",
        displayName: "User", status: "active", mustChangePassword: true, createdAt: timestamp, updatedAt: timestamp, lastLoginAt: null
      },
      credential: {
        userId: "user", passwordHash: await hasher.hash("synthetic-old-password"),
        passwordChangedAt: timestamp, credentialVersion: 1
      }
    });
    const service = new AuthenticationService({
      organisationId: "org", dummyPasswordHash: await hasher.hash("synthetic-dummy-password"),
      accounts: store.accounts, sessions: store.sessions, sessionCreation: store, passwordRotation: store,
      hasher, tokens: new CryptoSessionTokenProvider(), throttle: new InMemoryLoginThrottle(),
      audit: new AuditService(auditRepository, clock, ids), clock, ids
    });
    const login = await service.login("user@example.test", "synthetic-old-password", "local", "req-1");
    const replacement = await service.changePassword(
      login.token, login.csrfToken, "synthetic-old-password", "synthetic-new-password", "req-2"
    );
    await expect(service.authenticate(login.token)).rejects.toBeInstanceOf(AuthenticationError);
    expect((await service.authenticate(replacement.token)).mustChangePassword).toBe(false);
    await expect(service.login("user@example.test", "synthetic-old-password", "local", "req-3")).rejects.toBeInstanceOf(AuthenticationError);
    const audit = JSON.stringify(await auditRepository.listByOrganisation("org"));
    expect(audit).not.toContain("synthetic-old-password");
    expect(audit).not.toContain("synthetic-new-password");
    expect(audit).not.toContain(replacement.token);
  }, 20000);
});
