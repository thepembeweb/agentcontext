import { type AuditEvent, type TriggerState, hasTaskConfirmation, taskLimits, taskTriggerId, triggerLimits, validTriggerTransition } from "@agentcontext/domain";
import { confirmationIdentity } from "./task-schema";
import type { TriggerRepository } from "@agentcontext/ports";
import { fail } from "./errors";
import { appendAudit } from "./records";
import { decode, fingerprint, type Row, type Scope } from "./schema";
import type { TransactionContext } from "./transaction";
import { ArtifactDto } from "@agentcontext/contracts";

export type TaskOwner = Scope & { ownerId: string; generation: number };
const ownerCodec = ArtifactDto.pick({ organisationId: true, workspaceId: true, ownerId: true, generation: true });
export function captureTaskOwner(owner: TaskOwner) {
  return Object.freeze(ownerCodec.parse(owner));
}
export function sameOwner(scope: TaskOwner, value: TaskOwner) {
  return scope.organisationId === value.organisationId && scope.workspaceId === value.workspaceId &&
    scope.generation === value.generation && scope.ownerId === value.ownerId;
}
/** Workspace-scoped admissions can share organisation-wide quotas. Serialize their absent-row checks. */
export async function fenceTaskCapacity(tx: TransactionContext, organisationId: string) {
  const result = await tx.collection("iam_organisations").updateOne({ id: organisationId,singleton: "organisation",schemaVersion: 1,
    fence: { $lt: Number.MAX_SAFE_INTEGER } },{ $inc: { fence: 1 } });
  if (!result.modifiedCount) fail("not_found");
}

/** Short-lived repository view inside the same fenced transaction as the caller. */
export class MongoTriggers implements TriggerRepository {
  private readonly rows = new Map<string, TriggerState>();
  private constructor(private readonly tx: TransactionContext, private readonly scope: TaskOwner) {}
  static async open(tx: TransactionContext, owner: TaskOwner) {
    const scope = captureTaskOwner(owner);
    const result = new MongoTriggers(tx, scope);
    const rows = await tx.collection("task_triggers").page(scope, { id: 1 }, triggerLimits.definitions + 1);
    if (rows.length > triggerLimits.definitions) fail("invalid_record");
    for (const doc of rows) {
      const row = decode("task_triggers", doc);
      result.rows.set(row.id, row.value as TriggerState);
    }
    return result;
  }
  all() { return [...this.rows.values()].map(row => structuredClone(row.definition)); }
  get(id: string) { return structuredClone(this.rows.get(id) ?? null); }
  task(id: string) { return this.get(taskTriggerId(id)); }
  taskSummaries() {
    return [...this.rows.values()].flatMap(row => row.task ? [{ definition: structuredClone(row.definition),
      id: row.task.id, creationKey: row.task.creationKey }] : []);
  }
  async commit(next: TriggerState, expected: number, audit: AuditEvent, current: () => boolean) {
    const event = structuredClone(audit), d = next.definition;
    if (!current() || !sameOwner(this.scope,d) || d.principalId !== this.scope.ownerId ||
        event.organisationId !== d.organisationId || event.workspaceId !== d.workspaceId || event.actorId !== d.ownerId ||
        event.resourceId !== (next.task?.id ?? d.id)) return false;
    const doc = decode("task_triggers",{ ...this.scope, schemaVersion: 1, id: d.id, revision: d.revision,
      value: next, confirmation: confirmationIdentity(d.id,next.task?.creationKey) });
    const value = doc.value as TriggerState, previous = this.rows.get(doc.id);
    if (!validTriggerTransition(previous,value,expected)) return false;
    if (!previous) {
      if (hasTaskConfirmation(this.rows.values(),value)) return false;
      // Serialize absent receipts and organisation-wide quota admission with other workspace writers.
      const org = { organisationId: this.scope.organisationId };
      await fenceTaskCapacity(this.tx,org.organisationId);
      if (await this.tx.collection("task_triggers").count(org,triggerLimits.definitions) >= triggerLimits.definitions) return false;
      if (value.task) {
        const tasks = { ...org, "value.task": { $exists: true } };
        if (await this.tx.collection("task_triggers").count(tasks, taskLimits.perOrganisation) >= taskLimits.perOrganisation ||
            await this.tx.collection("task_triggers").count({ ...tasks, ownerId: this.scope.ownerId },taskLimits.perOwner) >= taskLimits.perOwner)
          return false;
      }
      await this.tx.collection("task_triggers").insertOne(doc);
    } else {
      const changed = await this.tx.collection("task_triggers").replaceOne({ ...this.scope, id: doc.id, revision: expected }, doc);
      if (!changed.modifiedCount) fail("conflict");
    }
    if (!previous || previous.definition.status !== value.definition.status || previous.definition.version !== value.definition.version)
      await this.schedule(value);
    await appendAudit(this.tx,event);
    if (!current()) fail("not_found");
    this.rows.set(doc.id,value);
    return true;
  }

  private async schedule(row: TriggerState) {
    const { organisationId, workspaceId, id, generation, version, revision, status, nextDue, updatedAt } = row.definition;
    const key = { organisationId, workspaceId, id };
    const old = await this.tx.collection("task_schedules").findOne(key);
    const previous = old && decode("task_schedules",old);
    const schedule = row.versions[version-1]!.input.schedule;
    const state = schedule.kind === "webhook" || status === "completed" || status === "cancelled" ? "absent" :
      status === "active" ? "enabled" : "disabled";
    const firstDue = nextDue ?? (previous?.desired.version === version ? previous.desired.firstDue : null);
    // A draft interval has no activation anchor, so there is nothing to provision yet.
    const desired = { ...key, generation, version, revision, schedule, firstDue,
      state: schedule.kind === "interval" && !firstDue ? "absent" : state };
    const held = previous?.claimUntil && previous.claimUntil > updatedAt ? previous.claimUntil : null;
    const next = decode("task_schedules",{ ...key,schemaVersion: 1,incarnation: previous?.incarnation ?? fingerprint([key,generation,revision]),
      desired,observedRevision: null,failures: 0,
      claimEpoch: previous?.claimEpoch ?? 0,invalidations: previous?.invalidations ?? 0,claimUntil: held,nextCheckAt: held ?? updatedAt });
    if (!previous) await this.tx.collection("task_schedules").insertOne(next);
    else if (!(await this.tx.collection("task_schedules").replaceOne({ ...key, "desired.revision": previous.desired.revision },next)).modifiedCount)
      fail("conflict");
  }
}

export type ScheduleRow = Row<"task_schedules">;
export async function reconcileTaskSchedules(runtime: import("./connection").MongoInfrastructure,
  provider: { reconcile(desired: ScheduleRow["desired"]): Promise<{ revision: number; state: string }> },
  clock: import("@agentcontext/ports").Clock, limit = 8) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32) fail("invalid_input");
  const rows = await runtime.transaction("schedule-due",tx => tx.collection("task_schedules").page({
    nextCheckAt: { $lte: clock.now().toISOString() } },{ nextCheckAt: 1,id: 1 },limit,"due_schedule"));
  let settled = 0;
  for (const raw of rows) {
    const row = decode("task_schedules",raw);
    const key = { organisationId: row.organisationId,workspaceId: row.workspaceId,id: row.id };
    const claimUntil = new Date(clock.now().getTime()+60000).toISOString(), epoch = row.claimEpoch+1;
    const held = await runtime.transaction("schedule-claim",tx => tx.collection("task_schedules").updateOne({
      ...key,incarnation: row.incarnation,"desired.revision": row.desired.revision,nextCheckAt: row.nextCheckAt,
      claimEpoch: row.claimEpoch,invalidations: row.invalidations,
      $or: [{ claimUntil: null },{ claimUntil: { $lte: clock.now().toISOString() } }]
    },{ $set: { claimEpoch: epoch,claimUntil,nextCheckAt: claimUntil } }));
    if (!held.modifiedCount) continue;
    let applied = false;
    try {
      const result = await provider.reconcile(structuredClone(row.desired));
      applied = result.revision === row.desired.revision && result.state === row.desired.state;
    } catch { /* An uncertain provider call stays due for reconciliation. */ }
    const failures = applied ? 0 : Math.min(20,row.failures + 1);
    const due = clock.now().getTime() + (applied ? 300000 : Math.min(300000, 1000 * 2 ** failures));
    const changed = await runtime.transaction("schedule-observed",async tx => {
      const collection = tx.collection("task_schedules");
      const acknowledged = await collection.updateOne({ ...key,incarnation: row.incarnation,"desired.revision": row.desired.revision,
        claimEpoch: epoch,invalidations: row.invalidations,claimUntil: { $gt: clock.now().toISOString() } },{ $set: { claimUntil: null,
          observedRevision: applied ? row.desired.revision : null,failures,nextCheckAt: new Date(due).toISOString() } });
      if (acknowledged.modifiedCount) {
        if (row.observedRevision !== row.desired.revision || !applied) {
          const receipt = fingerprint(["schedule-observation",row.incarnation,row.desired.revision,epoch]);
          await appendAudit(tx,{ id: receipt,organisationId: key.organisationId,workspaceId: key.workspaceId,actorId: null,
            action: "trigger:schedule_reconcile",resourceType: "trigger",resourceId: row.id,outcome: applied ? "success" : "failure",
            requestId: receipt,timestamp: clock.now().toISOString(),metadata: { revisionId: String(row.desired.revision) } });
        }
        return true;
      }
      // A lifecycle change can supersede an in-flight provider effect. Release our claim and repair immediately.
      // If another epoch has already run, invalidate its observation without releasing its lease.
      const current = await collection.findOne(key);
      if (current) {
        const latest = decode("task_schedules",current);
        const own = latest.incarnation === row.incarnation && latest.claimEpoch === epoch;
        await collection.updateOne({ ...key,incarnation: latest.incarnation,claimEpoch: latest.claimEpoch },{ $inc: { invalidations: 1 },$set: { observedRevision: null,
          nextCheckAt: own || !latest.claimUntil ? clock.now().toISOString() : latest.claimUntil,...(own && { claimUntil: null }) } });
      } else if (row.desired.state !== "absent") {
        // Terminal retention may have run after a replacement worker confirmed deletion.
        // Recover the deletion intent if the old provider call returns after that point.
        const source = await tx.collection("task_triggers").findOne(key);
        if (source) {
          const task = decode("task_triggers",source).value;
          const d = task.definition;
          if (d.status === "cancelled" || d.status === "completed") {
            const desired = { ...key,revision: d.revision,version: d.version,generation: d.generation,state: "absent",
              firstDue: null,schedule: task.versions[d.version-1]!.input.schedule };
            await collection.insertOne(decode("task_schedules",{ ...key,schemaVersion: 1,desired,observedRevision: null,
              incarnation: fingerprint(["restored",row.incarnation,epoch]),claimEpoch: 0,claimUntil: null,invalidations: 0,
              failures: 0,nextCheckAt: clock.now().toISOString() }));
          }
        }
      }
      return false;
    });
    if (changed && applied) settled++;
  }
  return settled;
}
