import { setTimeout as delay } from "node:timers/promises";
import { MongoExecutionOutbox, MongoSuspensionRecovery, PersistenceError, type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { QueueFailure } from "@agentcontext/adapters-sqs";
import { ExecutionQueueMessageDto, LogicalDeliveryIdDto } from "@agentcontext/contracts/execution";
import type { ExecutionNotificationQueue, NotificationDelivery } from "@agentcontext/ports/execution";
import { z } from "zod";
import { durableTaskAdmission } from "./task-background-admission";
import { executionAuthority, openDurableExecution, type DurableExecutionDependencies, type RecoveryDependencies } from "./durable-execution";

const integer = (lower: number,upper: number) => z.coerce.number().int().min(lower).max(upper);
export const ServiceSettings = z.object({
  concurrency: integer(1,32).default(1),leaseMs: integer(100,60000).default(15000),renewMs: integer(10,30000).default(4000),
  visibilitySeconds: integer(2,43200).default(30),visibilityRenewMs: integer(100,60000).default(8000),
  publisherClaimMs: integer(200,300000).default(30000),publicationAttempts: integer(1,100).default(8),
  backoffMs: integer(100,60000).default(500),maxBackoffMs: integer(100,900000).default(30000),
  suspensionCandidates: integer(1,64).default(8),suspensionConcurrency: integer(1,8).default(1),
  suspensionIntervalMs: integer(100,900000).default(5000),suspensionClaimMs: integer(100,300000).default(30000),
  suspensionPages: integer(1,8).default(1),
  shutdownMs: integer(100,120000).default(15000),recoveryBudget: integer(1,256).default(32)
}).strict().refine(c => c.renewMs < c.leaseMs && c.visibilityRenewMs < c.visibilitySeconds*1000 && c.backoffMs <= c.maxBackoffMs);
type Settings = z.output<typeof ServiceSettings>;
type Event = (name: string,fields?: { logicalId?: string; epoch?: number; classification?: string }) => void;
type Dependencies = { queue: ExecutionNotificationQueue; outbox: MongoExecutionOutbox; identity: string; config: Settings;
  random: () => number; event: Event; barrier?: (point: string) => Promise<void> };

function backoff(c: Settings,attempt: number,random: () => number) {
  const cap = Math.min(c.maxBackoffMs,c.backoffMs*2**Math.min(30,Math.max(0,attempt-1)));
  return Math.ceil(cap*(0.5+0.5*random()));
}
export async function publishOne(d: Dependencies) {
  const claim = await d.outbox.claim(d.identity,d.config.publisherClaimMs,d.config.publicationAttempts);
  if (!claim) return false;
  const { logicalId,epoch,executionId,simulationGeneration } = claim;
  const fields = { logicalId,epoch };
  d.event("publication_attempt",fields);
  await d.barrier?.("before-send");
  let providerId: string;
  try { providerId = await d.queue.publish({ executionId,simulationGeneration },logicalId); }
  catch (error) {
    const definitive = error instanceof QueueFailure && error.kind === "configuration";
    const classification = definitive ? "configuration" : "unknown_send";
    d.event("publication_failure",{ ...fields,classification });
    await d.outbox.settle(claim,{ status: definitive ? "failed" : "pending",error: classification,delayMs: backoff(d.config,claim.attempts,d.random) });
    return true;
  }
  await d.barrier?.("after-send");
  const written = await d.outbox.settle(claim,{ status: "published",providerId });
  d.event(written ? "published" : "publisher_superseded",fields);
  await d.barrier?.("after-publication-commit");
  return true;
}

// Schedule the next tick only after the preceding operation finishes.
function heartbeat(ms: number,signal: AbortSignal,action: (active: AbortSignal) => Promise<void>) {
  const stop = new AbortController();
  const active = AbortSignal.any([signal,stop.signal]);
  async function loop() {
    while (!active.aborted) {
      try { await delay(ms,undefined,{ signal: active }); } catch { return; }
      if (!active.aborted) await action(active);
    }
  }
  const finished = loop();
  return () => { stop.abort(); return finished; };
}
export type WorkerDependencies = Dependencies & { runtime: MongoInfrastructure; execution: DurableExecutionDependencies };
export async function consumeOne(d: WorkerDependencies,shutdown: AbortSignal) {
  const item = await d.queue.poll(shutdown);
  d.event("poll_completed",{ classification: !item ? "empty" : item === "invalid" ? "invalid" : "delivery" });
  if (!item) return false;
  if (item === "invalid") { d.event("invalid_message"); return true; }
  if (shutdown.aborted) return false;
  const message = ExecutionQueueMessageDto.parse(item.message);
  const logicalId = LogicalDeliveryIdDto.parse(item.logicalId);
  const { attempt,acknowledge,visibility } = item;
  const receipt: NotificationDelivery = Object.freeze({ message: Object.freeze(message),logicalId,attempt,acknowledge,visibility });
  d.event("delivery_started",{ logicalId });
  try { await handleDelivery(d,shutdown,receipt); }
  finally { d.event("delivery_finished",{ logicalId }); }
  return true;
}

async function handleDelivery(d: WorkerDependencies,shutdown: AbortSignal,receipt: NotificationDelivery) {
  const { message,logicalId,attempt } = receipt;
  d.event(attempt > 1 ? "redelivery" : "received",{ logicalId });
  await d.barrier?.("after-receive");
  let settled = false;
  try {
    const actor = await d.outbox.resolve(message,logicalId);
    if (!actor) { settled = true; d.event("obsolete_delivery",{ logicalId }); }
    else {
      const lost = new AbortController();
      const active = AbortSignal.any([shutdown,lost.signal]);
      const host = await openDurableExecution(d.runtime,actor,message.simulationGeneration,d.execution,active);
      const result = await host.run(message.executionId,d.identity,d.config.leaseMs,active,{
        logicalId,recoveryBudget: d.config.recoveryBudget,onClaim(fence) {
        const fields = { logicalId,epoch: fence.fencingToken };
        d.event("lease_acquired",fields);
        const stopLease = heartbeat(d.config.renewMs,active,async tick => {
          try {
            const renewed = await host.store.renewLease(fence,d.config.leaseMs);
            if (tick.aborted) return;
            if (!renewed) throw Error("expired");
            d.event("lease_renewed",fields);
            await d.barrier?.("after-lease-renewal");
          } catch { if (!tick.aborted) { lost.abort(); d.event("lease_lost",fields); } }
        });
        const stopVisibility = heartbeat(d.config.visibilityRenewMs,active,async () => {
          try { await receipt.visibility(d.config.visibilitySeconds); d.event("visibility_renewed",fields); }
          catch { d.event("visibility_uncertain",fields); }
        });
        return async () => { await Promise.all([stopLease(),stopVisibility()]); };
      } });
      if (d.execution.background && (result.status === "terminal" || result.status === "updated" && result.execution.completedAt))
        await durableTaskAdmission(d.runtime,d.execution).settle(actor,message.executionId,message.simulationGeneration);
      settled = ["terminal","obsolete","waiting-human","waiting-tool"].includes(result.status) || result.status === "updated" &&
        (!!result.execution.completedAt || ["waiting-human","waiting-tool"].includes(result.execution.status));
      d.event("worker_outcome",{ logicalId,classification: result.status });
    }
  } catch (error) {
    d.event("worker_failure",{ logicalId,classification: error instanceof PersistenceError ? error.code : "unavailable" });
  }
  if (settled) {
    await d.barrier?.("before-delete");
    try { await receipt.acknowledge(); d.event("acknowledged",{ logicalId }); }
    catch { d.event("acknowledgement_unknown",{ logicalId }); }
  } else if (!shutdown.aborted) {
    try { await receipt.visibility(Math.ceil(backoff(d.config,attempt,d.random)/1000)); }
    catch { d.event("retry_visibility_unknown",{ logicalId }); }
  }
}

// One pass consumes a fixed candidate budget across all slots. The caller paces successive passes.
export async function reconcileSuspensions(d: Pick<WorkerDependencies,"runtime"|"config"|"event"|"barrier"> & {execution: RecoveryDependencies},signal: AbortSignal) {
  const { config,event,barrier } = d;
  const recovery = new MongoSuspensionRecovery(d.runtime,d.execution.clock,d.execution.ids);
  const authority = executionAuthority(d.execution,true);
  const timing = { intervalMs: config.suspensionIntervalMs,retryMs: config.backoffMs,maxBackoffMs: config.maxBackoffMs,pages: config.suspensionPages };
  let remaining = config.suspensionCandidates;
  async function slot() {
    while (!signal.aborted && remaining-- > 0) {
      await barrier?.("before-suspension-select");
      if (signal.aborted) return;
      const claim = await recovery.claim(config.suspensionClaimMs);
      if (!claim) return;
      event("suspension_attempt");
      await barrier?.("after-suspension-claim");
      if (signal.aborted) return;
      try {
        const outcome = await recovery.reconcile(claim,timing,authority,barrier && (() => barrier("before-suspension-commit")));
        event("suspension_"+outcome);
        await barrier?.("after-suspension-commit");
      } catch (error) {
        event("suspension_failure",{ classification: error instanceof PersistenceError ? error.code : "unavailable" });
      }
    }
  }
  const slots = await Promise.allSettled(Array.from({ length: config.suspensionConcurrency },slot));
  for (const result of slots) if (result.status === "rejected") {
    event("suspension_selection_failure",{ classification: result.reason instanceof PersistenceError ? result.reason.code : "unavailable" });
    throw result.reason;
  }
  return false;
}

export async function serve(slots: number,signal: AbortSignal,idleMs: number,step: () => Promise<boolean>,event: Event) {
  async function loop() {
    let failures = 0;
    while (!signal.aborted) {
      try {
        const handled = await step();
        failures = 0;
        if (handled) continue;
      } catch (error) {
        if (signal.aborted) return;
        event("service_error",{ classification: error instanceof QueueFailure ? error.kind : error instanceof PersistenceError ? error.code : "unavailable" });
        if (error instanceof QueueFailure && error.kind === "configuration") throw error;
        failures = Math.min(failures+1,8);
      }
      try { await delay(Math.min(60000,idleMs*2**failures),undefined,{ signal }); } catch { return; }
    }
  }
  await Promise.all(Array.from({ length: slots },loop));
}
