import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { MongoExecutionOutbox, MongoInfrastructure, settings, verifyFoundation } from "@agentcontext/adapters-mongodb";
import { queueSettings, SqsExecutionQueue } from "@agentcontext/adapters-sqs";
import { openDurableExecution, type DurableExecutionDependencies } from "./durable-execution";
import { ServiceSettings,consumeOne,publishOne,serve } from "./queue-services";

async function main() {
  const [role,executionId,generation,epoch,operation] = process.argv.slice(2);
  if (!role || !["publisher","worker","health","reconcile"].includes(role)) throw Error("Invalid queue role");
  const env = process.env;
  const queue = new SqsExecutionQueue(queueSettings({ queueUrl: env.EXECUTION_QUEUE_URL,dlqUrl: env.EXECUTION_DLQ_URL,
    region: env.AWS_REGION,localEndpoint: env.EXECUTION_LOCAL_ENDPOINT,waitSeconds: env.QUEUE_POLL_SECONDS,
    visibilitySeconds: env.QUEUE_VISIBILITY_SECONDS,maxReceives: env.QUEUE_MAX_RECEIVES,timeoutMs: env.QUEUE_TIMEOUT_MS }));
  const config = ServiceSettings.parse({ concurrency: env.WORKER_CONCURRENCY,leaseMs: env.WORKER_LEASE_MS,renewMs: env.WORKER_RENEW_MS,
    visibilitySeconds: queue.config.visibilitySeconds,visibilityRenewMs: env.QUEUE_RENEW_MS,publisherClaimMs: env.PUBLISHER_CLAIM_MS,
    publicationAttempts: env.PUBLISHER_ATTEMPTS,backoffMs: env.QUEUE_BACKOFF_MS,maxBackoffMs: env.QUEUE_MAX_BACKOFF_MS,
    shutdownMs: env.WORKER_SHUTDOWN_MS,recoveryBudget: env.WORKER_RECOVERY_BUDGET });
  if (config.publisherClaimMs <= queue.config.timeoutMs) throw Error("Publisher claim must cover send timeout");
  const shutdown = new AbortController();
  const identity = role+"-"+randomUUID();
  const counts = new Map<string,number>();
  let activeDeliveries = 0;
  function event(name: string,fields = {}) {
    const count = (counts.get(name) ?? 0)+1;
    counts.set(name,count);
    if (name === "delivery_started") activeDeliveries++;
    if (name === "delivery_finished") activeDeliveries--;
    console.log(JSON.stringify({ role,identity,event: name,count,...(role === "worker" && { activeDeliveries }),...fields }));
  }
  event("queue_configured");
  const runtime = await MongoInfrastructure.open(settings({ uri: env.MONGODB_URI,database: env.MONGODB_DATABASE,environment: env.MONGODB_ENVIRONMENT }));
  event("mongo_connected");
  let deadline: NodeJS.Timeout | undefined;
  const stop = () => {
    if (shutdown.signal.aborted) return;
    shutdown.abort();
    event("draining");
    deadline = setTimeout(() => { event("shutdown_deadline"); process.exit(1); },config.shutdownMs);
    deadline.unref();
  };
  const supervise = (message: unknown) => { if (message === "shutdown") stop(); };
  if (process.send) process.on("message",supervise);
  process.on("SIGTERM",stop); process.on("SIGINT",stop);
  try {
    await verifyFoundation(runtime.db);
    event("mongo_ready");
    const health = await queue.health();
    event("queue_ready",health);
    const clock = { now: () => new Date() };
    const outbox = new MongoExecutionOutbox(runtime,clock);
    if (role === "health") { event("outbox_health",await outbox.health()); return; }
    const common = { outbox,queue,config,identity,random: Math.random,event };
    if (role === "publisher") {
      event("publisher_ready");
      return await serve(1,shutdown.signal,config.backoffMs,() => publishOne(common),event);
    }
    if (!env.WORKER_COMPOSITION) throw Error("Explicit worker composition required");
    const module = await import(pathToFileURL(resolve(env.WORKER_COMPOSITION)).href);
    if (typeof module.composeExecution !== "function") throw Error("Missing execution composition");
    const execution: DurableExecutionDependencies = await module.composeExecution(runtime);
    if (typeof execution?.model?.invoke !== "function" || typeof execution.clock?.now !== "function" ||
        typeof execution.ids?.next !== "function" || !execution.providerId || !execution.modelId || !execution.ceilings) throw Error("Invalid execution composition");
    if (role === "reconcile") {
      if (!executionId || !operation || !Number.isSafeInteger(Number(generation)) || !Number.isSafeInteger(Number(epoch))) throw Error("Missing repair identity");
      const actor = await outbox.origin(executionId,Number(generation));
      if (!actor) throw Error("Missing execution");
      const host = await openDurableExecution(runtime,actor,Number(generation),execution);
      event("repair_decision",{ classification: await host.store.reconcileDelivery(executionId,Number(epoch),operation) });
      return;
    }
    event("worker_ready",{ slots: config.concurrency });
    await serve(config.concurrency,shutdown.signal,config.backoffMs,() => consumeOne({ ...common,runtime,execution },shutdown.signal),event);
  } finally {
    shutdown.abort();
    queue.close();
    await runtime.close();
    clearTimeout(deadline);
    process.off("SIGTERM",stop); process.off("SIGINT",stop);
    process.off("message",supervise);
    event("closed");
  }
}
void main().catch(() => { console.error('{"event":"queue_service_failed"}'); process.exitCode = 1; });
