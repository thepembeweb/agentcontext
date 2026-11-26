import { describe, expect, it } from "vitest";
import type { Session } from "@agentcontext/domain";
import type { AccountRecord } from "@agentcontext/ports";
import { InMemoryIdentityStore } from "./identity-store";

const created = "2026-01-01T00:00:00.000Z";
const expires = "2026-01-01T01:00:00.000Z";
const account: AccountRecord = {
  user: {
    id: "user", organisationId: "org", organisationRole: "organisation-member", email: "user@example.test",
    displayName: "User", status: "invited", mustChangePassword: true, createdAt: created, updatedAt: created, lastLoginAt: null
  },
  credential: { userId: "user", passwordHash: "old-hash", passwordChangedAt: created, credentialVersion: 1 }
};
const oldSession: Session = {
  id: "old", userId: "user", secretHash: "old-token-hash", csrfSecretHash: "csrf-hash", credentialVersion: 1,
  createdAt: created, expiresAt: expires, lastActivityAt: created, revokedAt: null
};
const replacement: Session = { ...oldSession, id: "new", secretHash: "new-token-hash", credentialVersion: 2 };

describe("identity transaction contract", () => {
  it("atomically rotates credentials and sessions with optimistic concurrency", async () => {
    const store = new InMemoryIdentityStore();
    await store.accounts.create(account);
    await store.sessions.create(oldSession);
    const results = await Promise.all([
      store.rotatePassword("user", "old", 1, "new-hash", replacement, new Date(created)),
      store.rotatePassword("user", "old", 1, "other-hash", { ...replacement, id: "other", secretHash: "other-hash" }, new Date(created))
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const updated = await store.accounts.findById("user");
    expect(updated?.credential.credentialVersion).toBe(2);
    expect(updated?.user).toMatchObject({ status: "active", mustChangePassword: false });
    expect(await store.sessions.findActiveBySecretHash("old-token-hash", new Date(created))).toBeNull();
    const sessions = await Promise.all([
      store.sessions.findActiveBySecretHash("new-token-hash", new Date(created)),
      store.sessions.findActiveBySecretHash("other-hash", new Date(created))
    ]);
    expect(sessions.filter(Boolean)).toHaveLength(1);
  });

  it("does not mutate the credential or old session when the new session conflicts", async () => {
    const store = new InMemoryIdentityStore();
    await store.accounts.create(account);
    await store.sessions.create(oldSession);
    expect(await store.rotatePassword("user", "old", 1, "new-hash", { ...replacement, id: "old" }, new Date(created))).toBe(false);
    expect((await store.accounts.findById("user"))?.credential.passwordHash).toBe("old-hash");
    expect(await store.sessions.findActiveBySecretHash("old-token-hash", new Date(created))).not.toBeNull();
  });

  it("refuses a revoked session without changing credentials", async () => {
    const store = new InMemoryIdentityStore();
    await store.accounts.create(account);
    await store.sessions.create(oldSession);
    await store.sessions.revoke("old", new Date(created));
    expect(await store.rotatePassword("user", "old", 1, "new-hash", replacement, new Date(created))).toBe(false);
    expect((await store.accounts.findById("user"))?.credential.passwordHash).toBe("old-hash");
  });
});
