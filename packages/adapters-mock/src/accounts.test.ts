import { beforeEach, describe, expect, it } from "vitest";
import type { AccountRecord, AccountRepository } from "@agentcontext/ports";
import { InMemoryAccountRepository } from "./accounts";

function accountRepositoryContract(createRepository: () => AccountRepository) {
  describe("account repository contract", () => {
    let repository: AccountRepository;
    const time = "2026-01-01T00:00:00.000Z";
    const account: AccountRecord = {
      user: {
        id: "user", organisationId: "org", organisationRole: "organisation-member", email: "user@example.test",
        displayName: "User", status: "invited", mustChangePassword: true, createdAt: time, updatedAt: time, lastLoginAt: null
      },
      credential: { userId: "user", passwordHash: "synthetic-hash", passwordChangedAt: time, credentialVersion: 1 }
    };
    beforeEach(() => { repository = createRepository(); });

    it("creates and finds accounts by normalized email without sharing mutable records", async () => {
      expect(await repository.create(account)).toBe(true);
      const loaded = await repository.findByEmail(" USER@EXAMPLE.TEST ");
      expect(loaded).toEqual(account);
      if (loaded) loaded.credential.passwordHash = "changed";
      expect((await repository.findById("user"))?.credential.passwordHash).toBe("synthetic-hash");
    });

    it("enforces unique IDs and emails during concurrent creation", async () => {
      const other = { user: { ...account.user, id: "other" }, credential: { ...account.credential, userId: "other" } };
      expect((await Promise.all([repository.create(account), repository.create(other)])).filter(Boolean)).toHaveLength(1);
      const winner = await repository.findByEmail(account.user.email);
      expect(winner).not.toBeNull();
      if (!winner) throw new Error("Missing winning account");
      expect(await repository.create({ ...winner, user: { ...winner.user, email: "other@example.test" } })).toBe(false);
    });

    it("rejects malformed or mismatched account records", async () => {
      await expect(repository.create({ ...account, user: { ...account.user, email: "USER@example.test" } })).rejects.toThrow();
      await expect(repository.create({ ...account, credential: { ...account.credential, userId: "other" } })).rejects.toThrow();
      expect(await repository.findById("user")).toBeNull();
    });
  });
}

accountRepositoryContract(() => new InMemoryAccountRepository());
