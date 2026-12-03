import type { Clock, IdGenerator } from "@agentcontext/ports";
import { z } from "zod";
import type { MongoInfrastructure } from "./connection";
import { fail } from "./errors";
import { recoverExecution } from "./execution-recovery";
import type { ExecutionAuthority } from "./execution-store";
import { actorOf } from "./records";
import { executionScope } from "./execution-unit";
import { attribution, decode, id, parse, revision } from "./schema";

const kind = z.enum(["waiting-human","waiting-tool"]);
const claimSchema = attribution.extend({ executionId: id,simulationGeneration: revision,kind,revision,claimId: id,
  deadlineMs: z.number().int().safe().nonnegative().nullable(),approvalId: id.nullable(),invocationId: id.nullable() }).strict();
export type SuspensionClaim = Readonly<z.infer<typeof claimSchema>>;
const order = { "recovery.dueMs": 1,executionId: 1 } as const;
export const suspensionIndex = { collection: "exec_records" as const,name: "suspension_due",keys: ["value.status",...Object.keys(order)],unique: false };

function due(now: number) {
  // Null also matches a published 004 row without a schedule. The non-sparse index includes both.
  return { "value.status": { $in: kind.options },$or: [{ "recovery.dueMs": null },{ "recovery.dueMs": { $lte: now } }] };
}
const timing = z.object({ intervalMs: revision.max(900000),retryMs: revision.max(900000),maxBackoffMs: revision.max(900000),
  pages: revision.max(8) }).strict().refine(t => t.retryMs <= t.maxBackoffMs);

export class MongoSuspensionRecovery {
  constructor(private readonly runtime: MongoInfrastructure,private readonly clock: Clock,private readonly ids: IdGenerator) {}

  health() {
    return this.runtime.transaction("suspension-health",async tx => {
      const records = tx.collection("exec_records"),now = this.clock.now().getTime();
      const count = await records.count(due(now),101,suspensionIndex.name);
      const [first] = await records.page(due(now),order,1,suspensionIndex.name);
      const since = first?.recovery?.dueMs ?? Date.parse(first?.value?.updatedAt);
      return { due: count,countCap: 101,oldestDueMs: Number.isFinite(since) ? Math.max(0,now-since) : 0 };
    });
  }

  async claim(ttlMs: number) {
    parse(revision.max(300000),ttlMs);
    const claimId = parse(id.max(128),this.ids.next("suspension"));
    const selected = await this.runtime.transaction("suspension-claim",async tx => {
      const now = this.clock.now().getTime(),records = tx.collection("exec_records");
      const [row] = await records.page(due(now),order,1,suspensionIndex.name);
      if (!row) return null;
      // Reserve before decoding historical evidence. A bad candidate cannot monopolise the head.
      const { organisationId,workspaceId,executionId,simulationGeneration,principalId,sessionId,deadlineMs } = row;
      const scope = { organisationId,workspaceId,executionId,simulationGeneration,principalId,sessionId };
      const schedule = row.recovery ?? { attempts: 0,failures: 0,expiryMs: null };
      const claimed = { ...schedule,attempts: schedule.attempts+1,claimId,dueMs: now+ttlMs };
      const changed = await records.updateOne({ _id: row._id,...scope,"value.status": row.value.status,"value.revision": row.value.revision,
        "recovery.dueMs": schedule.dueMs ?? null },{ $set: { recovery: claimed } });
      if (changed.matchedCount !== 1) fail("conflict");
      return { ...scope,deadlineMs,kind: row.value.status,revision: row.value.revision,claimId,
        approvalId: row.suspension?.approvalId ?? null,invocationId: row.suspension?.invocationId ?? null };
    });
    return selected && Object.freeze(parse(claimSchema,selected));
  }

  reconcile(command: SuspensionClaim,settings: z.input<typeof timing>,authority: ExecutionAuthority,
    beforeCommit?: () => Promise<void>) {
    const { kind: status,revision: expected,claimId,approvalId,invocationId,...scope } = parse(claimSchema,command);
    const config = parse(timing,settings);
    return this.runtime.transaction("suspension-reconcile",async tx => {
      const records = tx.collection("exec_records"),now = this.clock.now().getTime();
      const filter = { ...scope,"value.status": status,"value.revision": expected,"recovery.claimId": claimId,"recovery.dueMs": { $gt: now },
        "suspension.approvalId": approvalId,"suspension.invocationId": invocationId };
      const found = await records.findOne(filter);
      if (!found) return "obsolete" as const;
      const row = decode("exec_records",found),schedule = row.recovery!;
      const expires = schedule.dueMs,actor = actorOf(row);
      let result = await recoverExecution(tx,row,now,authority,actor);
      for (let page = 1; result === "pending" && page < config.pages; page++) result = await recoverExecution(tx,row,now,authority,actor);
      if (result !== "terminal") {
        if (result === "complete") fail("invalid_record");
        const unresolved = result === "gap" || result === "unproven";
        const failures = unresolved ? schedule.failures+1 : 0;
        const delay = unresolved ? Math.min(config.maxBackoffMs,config.retryMs*2**Math.min(failures-1,20)) :
          result === "pending" ? config.retryMs : config.intervalMs;
        let expiryMs = schedule.expiryMs;
        if (approvalId && expiryMs === null) {
          const approval = await tx.collection("exec_approvals").findOne({ ...executionScope(row.value),"value.id": approvalId });
          if (approval) expiryMs = Date.parse(decode("exec_approvals",approval).value.expiresAt);
        }
        const dueMs = Math.min(now+delay,row.deadlineMs ?? Infinity,expiryMs !== null && expiryMs > now ? expiryMs : Infinity);
        const changed = await records.updateOne(filter,{ $set: { recovery: { ...schedule,failures,expiryMs,dueMs,claimId: null,lastMs: now,outcome: result } } });
        if (!changed.matchedCount) fail("conflict");
      }
      await beforeCommit?.();
      const end = this.clock.now().getTime();
      if (end < now || end >= expires) fail("conflict");
      return result;
    });
  }
}
