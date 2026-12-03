import { LogicalDeliveryIdDto, QueueNotificationDto } from "@agentcontext/contracts/execution";
import { z } from "zod";
import type { Clock } from "@agentcontext/ports";
import type { MongoInfrastructure } from "./connection";
import type { TransactionContext } from "./transaction";
import { executionScope, type ExecutionUnit } from "./execution-unit";
import { decode, fingerprint, id, parse, type Row } from "./schema";
import { fail } from "./errors";

type Intent = Row<"exec_outbox">;
type Scope = ReturnType<typeof executionScope>;
export async function insertIntent(u: ExecutionUnit, kind: Intent["kind"]) {
  const { scope,now,tx,row } = u;
  const revision = row.value.revision;
  const logicalId = fingerprint({ ...scope,kind,revision });
  await tx.collection("exec_outbox").insertOne(decode("exec_outbox",{
    schemaVersion: 1,...scope,logicalId,kind,revision,status: "pending",createdMs: now,dueMs: now,
    attempts: 0,budgetStart: 0,epoch: 0,owner: null,attemptedMs: null,error: null,providerId: null,publishedMs: null,repairOperation: null
  }));
  return logicalId;
}
export async function currentIntent(tx: TransactionContext, scope: Scope) {
  const [doc] = await tx.collection("exec_outbox").page(scope,{ revision: -1 },1);
  return doc ? decode("exec_outbox",doc) : null;
}

export type PublicationClaim = Readonly<Pick<Intent,"executionId"|"simulationGeneration"|"logicalId"|"epoch"|"attempts"> & { owner: string }>;
const settlement = z.union([z.object({ status: z.literal("published"),providerId: id }).strict(),
  z.object({ status: z.enum(["failed","pending"]),error: z.enum(["configuration","unknown_send"]),delayMs: z.number().int().min(0).max(900000) }).strict()]);
type Settlement = z.infer<typeof settlement>;

export class MongoExecutionOutbox {
  constructor(private readonly runtime: MongoInfrastructure, private readonly clock: Clock,private readonly afterSettlementWrite?: () => Promise<void>) {}

  claim(owner: string, ttlMs: number, budget: number) {
    parse(id,owner);
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 300000 || !Number.isSafeInteger(budget) || budget < 1 || budget > 100) fail("invalid_input");
    return this.runtime.transaction("outbox-claim",async tx => {
      const now = this.clock.now().getTime();
      const [doc] = await tx.collection("exec_outbox").page({ status: { $in: ["pending","claimed"] },dueMs: { $lte: now } },{ dueMs: 1,logicalId: 1 },1);
      if (!doc) return null;
      const intent = decode("exec_outbox",doc);
      const { logicalId,executionId,simulationGeneration,organisationId,workspaceId } = intent;
      const scope = { executionId,simulationGeneration,organisationId,workspaceId };
      const record = await tx.collection("exec_records").findOne(scope);
      const value = record && decode("exec_records",record).value;
      const status = !value || value.completedAt || !["queued","running"].includes(value.status) ||
        (await currentIntent(tx,scope))?.logicalId !== logicalId ? "obsolete" :
        intent.attempts-intent.budgetStart >= budget ? "failed" : "claimed";
      const claimed = status === "claimed";
      const row = decode("exec_outbox",{ ...intent,status,owner: claimed ? owner : null,epoch: intent.epoch+1,
        attempts: intent.attempts+Number(claimed),attemptedMs: claimed ? now : intent.attemptedMs,dueMs: now+ttlMs,
        error: status === "failed" ? "budget" : intent.status === "claimed" ? "unknown_send" : intent.error });
      const updated = await tx.collection("exec_outbox").replaceOne({ logicalId,epoch: intent.epoch,status: intent.status },row);
      if (updated.matchedCount !== 1) fail("conflict");
      return claimed ? Object.freeze({ logicalId,executionId,simulationGeneration,epoch: row.epoch,attempts: row.attempts,owner }) : null;
    });
  }

  settle(command: PublicationClaim, outcome: Settlement) {
    const logicalId = parse(LogicalDeliveryIdDto,command.logicalId),owner = parse(id,command.owner);
    const epoch = parse(z.number().int().safe().positive(),command.epoch);
    const result = parse(settlement,outcome);
    return this.runtime.transaction("outbox-settle",async tx => {
      const now = this.clock.now().getTime();
      const filter = { logicalId,epoch,owner,status: "claimed",dueMs: { $gt: now } };
      const found = await tx.collection("exec_outbox").findOne(filter);
      if (!found) {
        if (result.status !== "published") return false;
        // A lost commit response can replay the identical settlement after ownership was cleared.
        const committed = await tx.collection("exec_outbox").findOne({ logicalId,epoch,status: "published",settledOwner: owner,providerId: result.providerId });
        return committed !== null;
      }
      const previous = decode("exec_outbox",found);
      const row = decode("exec_outbox",result.status === "published" ?
        { ...previous,status: result.status,owner: null,settledOwner: owner,publishedMs: now,providerId: result.providerId,error: null } :
        { ...previous,status: result.status,owner: null,dueMs: now+result.delayMs,error: result.error });
      if (!(await tx.collection("exec_outbox").replaceOne(filter,row)).matchedCount) return false;
      await this.afterSettlementWrite?.();
      const end = this.clock.now().getTime();
      if (end < now || end >= previous.dueMs) fail("conflict");
      return true;
    });
  }

  health() {
    return this.runtime.transaction("outbox-health",async tx => {
      const col = tx.collection("exec_outbox"), now = this.clock.now().getTime();
      const pending = await col.count({ status: "pending" },101);
      const claims = await col.count({ status: "claimed" },101);
      const expired = await col.count({ status: "claimed",dueMs: { $lte: now } },101);
      const failed = await col.count({ status: "failed" },101);
      const [oldest] = await col.page({ status: "pending" },{ dueMs: 1,logicalId: 1 },1);
      return { pending,claims,expired,failed,countCap: 101,oldestOverdueMs: oldest ? Math.max(0,now-decode("exec_outbox",oldest).dueMs) : 0 };
    });
  }

  origin(executionId: string, simulationGeneration: number) {
    const { schemaVersion: _version,...route } = QueueNotificationDto.parse({ executionId,simulationGeneration,schemaVersion: 1 });
    return this.runtime.transaction("outbox-origin",async tx => {
      const found = await tx.collection("exec_records").findOne(route);
      if (!found) return null;
      const { organisationId,workspaceId,principalId,sessionId } = decode("exec_records",found);
      return { organisationId,workspaceId,principalId,sessionId };
    });
  }

  // Only persisted attribution can open the session-bound durable execution host.
  resolve(message: { executionId: string; simulationGeneration: number }, deliveryId: string) {
    const route = QueueNotificationDto.parse({ ...message,schemaVersion: 1 });
    const logicalId = parse(LogicalDeliveryIdDto,deliveryId);
    return this.runtime.transaction("outbox-resolve",async tx => {
      const found = await tx.collection("exec_outbox").findOne({ logicalId,...route });
      if (!found) return null;
      const { organisationId,workspaceId,executionId,simulationGeneration } = decode("exec_outbox",found);
      const scope = { organisationId,workspaceId,executionId,simulationGeneration };
      if ((await currentIntent(tx,scope))?.logicalId !== logicalId) return null;
      const record = await tx.collection("exec_records").findOne(scope);
      if (!record) return null;
      const { principalId,sessionId } = decode("exec_records",record);
      return { organisationId,workspaceId,principalId,sessionId };
    });
  }
}
