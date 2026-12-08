import type { SecretReference } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";
import type { AtlassianGrantReservation, AtlassianRefreshAttempt } from "./atlassian-setup-schema";
import type { MongoAtlassianGrantRegistry } from "./atlassian-grants";
import type { TransactionContext } from "./transaction";
import { decode, fingerprint } from "./schema";
import { fail } from "./errors";

type Outcome = AtlassianRefreshAttempt["outcome"];
type Block = Extract<Outcome, { phase: "blocked" }>["reason"];

export class MongoAtlassianRefresh {
  constructor(private readonly database: string, private readonly grants: MongoAtlassianGrantRegistry,
    private readonly clock: Clock, private readonly configuration: { id: string; revision: number; pin: string }) {}

  private applications(tx: TransactionContext) {
    return tx.collection("atlassian_application_revisions", this.database);
  }

  private attempts(tx: TransactionContext) {
    return tx.collection("atlassian_refresh_attempts", this.database);
  }

  async registerConfiguration(tx: TransactionContext) {
    const { id, revision, pin } = this.configuration;
    const applications = this.applications(tx);
    const raw = await applications.findOne({ id });
    if (!raw) {
      await applications.insertOne(decode("atlassian_application_revisions", { schemaVersion: 1, id, revision, pin, fence: 0 }));
      return;
    }
    const previous = decode("atlassian_application_revisions", raw);
    if (previous.revision > revision || (previous.revision === revision && previous.pin !== pin)) fail("conflict");
    if (previous.revision === revision) return;
    if (!(await applications.updateOne({ id, revision: previous.revision, pin: previous.pin }, {
      $set: { revision, pin, fence: 0 }
    })).modifiedCount) fail("conflict");
  }

  async authorize(tx: TransactionContext, grant: AtlassianGrantReservation) {
    const result = await this.applications(tx).updateOne({
      ...this.configuration, fence: { $lt: Number.MAX_SAFE_INTEGER }
    }, { $inc: { fence: 1 } });
    if (!result.modifiedCount) fail("conflict");
    await this.grants.fence(tx, grant);
  }

  async current(tx: TransactionContext, generation: string, previous: SecretReference) {
    const id = fingerprint([generation, previous.versionId]);
    const raw = await this.attempts(tx).findOne({ id });
    if (!raw) return null;
    const row = decode("atlassian_refresh_attempts", raw);
    if (fingerprint(row.previous) !== fingerprint(previous)) fail("conflict");
    return row;
  }

  private async change(tx: TransactionContext, row: AtlassianRefreshAttempt, patch: Partial<AtlassianRefreshAttempt>) {
    const next = decode("atlassian_refresh_attempts", { ...row, ...patch, changedAt: this.clock.now().getTime() });
    if (!(await this.attempts(tx).replaceOne(row, next)).modifiedCount) fail("conflict");
    return next;
  }

  async claim(tx: TransactionContext, generation: string, previous: SecretReference, attemptId: string, authority: string, deadline: number) {
    const now = this.clock.now().getTime();
    if (now >= deadline) fail("not_found");
    const current = await this.current(tx, generation, previous);
    if (current) {
      if (current.outcome.phase === "blocked" || current.outcome.phase === "committed" || now < current.deadline) return null;
      if (current.outcome.phase === "dispatched") {
        await this.change(tx, current, { outcome: { phase: "blocked", reason: "outcome-unknown" } });
        return null;
      }
      if (current.outcome.phase === "admitting" && current.authority !== authority) return null;
      return this.change(tx, current, { deadline, authority, fence: current.fence + 1,
        attemptId: current.outcome.phase === "claimed" ? attemptId : current.attemptId });
    }
    const claimed = decode("atlassian_refresh_attempts", {
      schemaVersion: 1, id: fingerprint([generation, previous.versionId]), generation, previous,
      deadline, attemptId, authority, fence: 1, changedAt: now, outcome: { phase: "claimed" }
    });
    await this.attempts(tx).insertOne({ ...claimed });
    return claimed;
  }

  advance(tx: TransactionContext, row: AtlassianRefreshAttempt, outcome: Outcome) {
    const allowed = row.outcome.phase === "claimed" ? outcome.phase === "dispatched"
      : row.outcome.phase === "dispatched" ? outcome.phase === "admitting" || outcome.phase === "blocked"
      : row.outcome.phase === "admitting" && outcome.phase === "committed" &&
        fingerprint(row.outcome.intent) === fingerprint(outcome.intent);
    if (!allowed || this.clock.now().getTime() >= row.deadline) fail("conflict");
    return this.change(tx, row, { outcome });
  }

  block(tx: TransactionContext, row: AtlassianRefreshAttempt, reason: Block) {
    return this.advance(tx, row, { phase: "blocked", reason });
  }
}
