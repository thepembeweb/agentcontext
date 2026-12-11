import type { Clock } from "@agentcontext/ports";
import type { TransactionContext } from "./transaction";
import type { MongoInfrastructure } from "./connection";
import { decode, fingerprint } from "./schema";
import { appendAudit } from "./records";
import { fail } from "./errors";
import { captureTaskOwner, type TaskOwner } from "./task-triggers";

/** Compact an acknowledged terminal schedule into a permanently discoverable deletion intent. */
export async function retireTaskSchedules(runtime: MongoInfrastructure, owner: TaskOwner, clock: Clock,
  options: { retentionMs: number; limit: number; status: "completed" | "cancelled"; after?: string | undefined; dryRun: boolean;
    authorize?: (tx: TransactionContext) => Promise<() => boolean> }) {
  const scope = captureTaskOwner(owner), { retentionMs,limit,status,after,dryRun } = options;
  if (!Number.isSafeInteger(retentionMs) || retentionMs < 60000 || retentionMs > 3650 * 86400000 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 64 || !["completed","cancelled"].includes(status) ||
      (after !== undefined && !/^[A-Za-z0-9_-]{1,128}$/u.test(after))) fail("invalid_input");
  const cutoff = new Date(clock.now().getTime()-retentionMs).toISOString();
  return runtime.transaction("schedule-retention",async tx => {
    const current = await options.authorize?.(tx) ?? (() => true);
    if (!current()) fail("not_found");
    const docs = await tx.collection("task_triggers").page({ ...scope,"value.definition.status": status,
      "value.definition.updatedAt": { $lte: cutoff },...(after && { id: { $gt: after } }) },{ id: 1 },limit+1,"terminal_task_history");
    let eligible = 0,compacted = 0;
    for (const doc of docs.slice(0,limit)) {
      const task = decode("task_triggers",doc);
      if (task.value.task?.cancelling.length || task.value.occurrences.some(o => o.status === "preparing" ||
        task.value.task?.backgroundConsent && o.executionId && !task.value.task.settled.includes(o.executionId))) continue;
      const key = { organisationId: scope.organisationId,workspaceId: scope.workspaceId,id: task.id };
      const raw = await tx.collection("task_schedules").findOne(key);
      if (!raw) continue;
      const row = decode("task_schedules",raw);
      if (!("schedule" in row.desired) || row.desired.state !== "absent" || row.claimUntil || row.observedRevision !== row.desired.revision ||
          row.desired.version !== task.value.definition.version || row.desired.generation !== scope.generation) continue;
      eligible++;
      if (!dryRun) {
        const result = await tx.collection("task_schedules").updateOne({ ...key,incarnation: row.incarnation,"desired.revision": row.desired.revision,
          claimEpoch: row.claimEpoch,claimUntil: null,observedRevision: row.observedRevision, "desired.schedule": { $exists: true } },
          { $unset: { "desired.schedule": "", "desired.firstDue": "" } });
        if (result.modifiedCount) {
          const receipt = fingerprint(["schedule-retention",scope,row.incarnation,row.desired.revision]);
          await appendAudit(tx,{ id: receipt,organisationId: scope.organisationId,workspaceId: scope.workspaceId,actorId: null,
            action: "trigger:schedule_retention",resourceType: "trigger",resourceId: row.id,outcome: "success",requestId: receipt,
            timestamp: clock.now().toISOString(),metadata: { revisionId: String(row.desired.revision) } });
          compacted++;
        }
      }
    }
    if (!current()) fail("not_found");
    return { eligible,compacted,next: docs.length > limit ? decode("task_triggers",docs[limit-1]).id : null };
  });
}
