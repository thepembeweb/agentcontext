import { beforeEach, describe, expect, it } from "vitest";
import type { Session } from "@agentcontext/domain";
import type { SessionRepository } from "@agentcontext/ports";
import { InMemorySessionRepository } from "./sessions";

function sessionRepositoryContract(createRepository: () => SessionRepository) {
  describe("session repository contract", () => {
    let repository: SessionRepository;
    const created = "2026-01-01T00:00:00.000Z";
    const expiry = "2026-01-01T01:00:00.000Z";
    const session: Session = {
      id: "session", userId: "user", secretHash: "hash", csrfSecretHash: "csrf-hash", credentialVersion: 1,
      createdAt: created, expiresAt: expiry, lastActivityAt: created, revokedAt: null
    };
    beforeEach(() => { repository = createRepository(); });

    it("creates and finds active sessions without leaking mutable storage", async () => {
      expect(await repository.create(session)).toBe(true);
      const result = await repository.findActiveBySecretHash("hash", new Date(created));
      expect(result).toEqual(session);
      if (result) result.userId = "changed";
      expect((await repository.findActiveBySecretHash("hash", new Date(created)))?.userId).toBe("user");
    });

    it("atomically rejects concurrent duplicate ids and hashes", async () => {
      expect((await Promise.all([repository.create(session), repository.create({ ...session })])).filter(Boolean)).toHaveLength(1);
      expect(await repository.create({ ...session, id: "other" })).toBe(false);
      expect(await repository.create({ ...session, secretHash: "other" })).toBe(false);
    });

    it("expires exactly at the deadline and does not reactivate on touch", async () => {
      await repository.create(session);
      expect(await repository.findActiveBySecretHash("hash", new Date(expiry))).toBeNull();
      expect(await repository.touch("session", new Date(expiry))).toBeNull();
      expect(await repository.findActiveBySecretHash("hash", new Date("2025-12-31T23:59:59.000Z"))).toBeNull();
    });

    it("revokes all of one user's sessions without affecting others", async () => {
      await repository.create(session);
      await repository.create({ ...session, id: "second", secretHash: "second" });
      await repository.create({ ...session, id: "other", userId: "other", secretHash: "other" });
      expect(await repository.revokeForUser("user", new Date(created))).toBe(2);
      expect(await repository.revokeForUser("user", new Date(created))).toBe(0);
      expect(await repository.findActiveBySecretHash("hash", new Date(created))).toBeNull();
      expect(await repository.touch("session", new Date(created))).toBeNull();
      expect(await repository.findActiveBySecretHash("other", new Date(created))).not.toBeNull();
      expect(await repository.revoke("other", new Date(created))).toBe(true);
      expect(await repository.revoke("other", new Date(created))).toBe(false);
    });

    it("rejects invalid timestamps and does not move activity backward", async () => {
      await expect(repository.create({ ...session, expiresAt: created })).rejects.toThrow();
      await repository.create(session);
      const later = new Date("2026-01-01T00:30:00.000Z");
      await repository.touch("session", later);
      expect((await repository.touch("session", new Date(created)))?.lastActivityAt).toBe(later.toISOString());
      await expect(repository.revokeForUser("user", new Date("invalid"))).rejects.toThrow();
      expect(await repository.findActiveBySecretHash("hash", later)).not.toBeNull();
    });

    it("does not partially revoke when a timestamp predates a session", async () => {
      await repository.create(session);
      await repository.create({
        ...session, id: "later", secretHash: "later",
        createdAt: "2026-01-01T00:15:00.000Z", lastActivityAt: "2026-01-01T00:15:00.000Z"
      });
      await expect(repository.revokeForUser("user", new Date(created))).rejects.toThrow();
      expect(await repository.findActiveBySecretHash("hash", new Date(created))).not.toBeNull();
    });
  });
}

sessionRepositoryContract(() => new InMemorySessionRepository());
