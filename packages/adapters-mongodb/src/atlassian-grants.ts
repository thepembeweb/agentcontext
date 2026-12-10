import { fail, PersistenceError } from "./errors";
import { decode, fingerprint } from "./schema";
import { atlassianGrantReservation, type AtlassianGrantReservation } from "./atlassian-setup-schema";
import type { MongoInfrastructure } from "./connection";
import type { TransactionContext } from "./transaction";

/**
 * A grant owner and the exact acquisition generation live in one registry transaction.
 * Both acquisition and cancellation write the generation key, including when no owner exists.
 */
export class MongoAtlassianGrantRegistry {
  constructor(private readonly runtime: MongoInfrastructure) {}

  private find(tx: TransactionContext, id: string) {
    return tx.collection("atlassian_grant_reservations").findOne({ id });
  }

  private record(reservation: AtlassianGrantReservation, kind: "owner" | "held" | "closed") {
    return decode("atlassian_grant_reservations", {
      ...reservation, schemaVersion: 1, kind, id: kind === "owner" ? reservation.grantKey : reservation.generation
    });
  }

  private matches(row: unknown, reservation: AtlassianGrantReservation, kind: "owner" | "held" | "closed") {
    if (!row) return false;
    const { fence: _fence, ...identity } = decode("atlassian_grant_reservations", row);
    return fingerprint(identity) === fingerprint(this.record(reservation, kind));
  }

  private async race<T>(run: () => Promise<T>) {
    try { return await run(); }
    catch (error) {
      if (error instanceof PersistenceError && error.code === "duplicate") return run();
      throw error;
    }
  }

  acquire(raw: AtlassianGrantReservation) {
    const reservation = atlassianGrantReservation.parse(raw);
    return this.race(() => this.runtime.transaction("atlassian-grant-acquire", async tx => {
      const generation = await this.find(tx, reservation.generation);
      if (this.matches(generation, reservation, "closed")) return "closed" as const;
      const owner = await this.find(tx, reservation.grantKey);
      if (generation) {
        if (!this.matches(generation, reservation, "held") || !this.matches(owner, reservation, "owner")) fail("conflict");
        return "held" as const;
      }
      if (owner) return "occupied" as const;
      const collection = tx.collection("atlassian_grant_reservations");
      await collection.insertOne(this.record(reservation, "held"));
      await collection.insertOne(this.record(reservation, "owner"));
      return "held" as const;
    }));
  }

  /** This write and exact-generation release contend on the same document. */
  async fence(tx: TransactionContext, reservation: AtlassianGrantReservation, database = this.runtime.db.databaseName) {
    const collection = tx.collection("atlassian_grant_reservations", database);
    const generation = this.record(reservation, "held");
    const owner = this.record(reservation, "owner");
    if (!this.matches(await collection.findOne({ id: owner.id }), reservation, "owner")) fail("conflict");
    const result = await collection.updateOne({
      ...generation, $or: [{ fence: { $exists: false } }, { fence: { $lt: Number.MAX_SAFE_INTEGER } }]
    }, { $inc: { fence: 1 } });
    if (!result.modifiedCount) fail("conflict");
  }

  async held(tx: TransactionContext, reservation: AtlassianGrantReservation, database = this.runtime.db.databaseName) {
    const collection = tx.collection("atlassian_grant_reservations", database);
    return this.matches(await collection.findOne({ id: reservation.generation }), reservation, "held") &&
      this.matches(await collection.findOne({ id: reservation.grantKey }), reservation, "owner");
  }

  assertHeld(raw: AtlassianGrantReservation) {
    const reservation = atlassianGrantReservation.parse(raw);
    return this.runtime.transaction("atlassian-grant-check", async tx => {
      const generation = await this.find(tx, reservation.generation);
      const owner = await this.find(tx, reservation.grantKey);
      if (!this.matches(generation, reservation, "held") || !this.matches(owner, reservation, "owner")) fail("conflict");
    });
  }

  release(raw: AtlassianGrantReservation) {
    const reservation = atlassianGrantReservation.parse(raw);
    const closed = this.record(reservation, "closed");
    return this.race(() => this.runtime.transaction("atlassian-grant-release", async tx => {
      const generation = await this.find(tx, reservation.generation);
      if (this.matches(generation, reservation, "closed")) return;
      const collection = tx.collection("atlassian_grant_reservations");
      if (!generation) {
        await collection.insertOne(closed);
        return;
      }
      if (!this.matches(generation, reservation, "held")) fail("conflict");
      const held = this.record(reservation, "held"), owner = this.record(reservation, "owner");
      if (!(await collection.replaceOne(held, closed)).modifiedCount ||
          !(await collection.deleteOne(owner)).deletedCount) fail("conflict");
    }));
  }

  assertReleased(raw: AtlassianGrantReservation) {
    const reservation = atlassianGrantReservation.parse(raw);
    return this.runtime.transaction("atlassian-grant-release-check", async tx => {
      const generation = await this.find(tx, reservation.generation);
      const owner = await this.find(tx, reservation.grantKey);
      if (!this.matches(generation, reservation, "closed") || this.matches(owner, reservation, "owner")) fail("conflict");
    });
  }
}
