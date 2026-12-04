import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { MongoInfrastructure,MongoExecutionOutbox } from "@agentcontext/adapters-mongodb";
import { SqsExecutionQueue,queueSettings } from "@agentcontext/adapters-sqs";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { composeExecution } from "./queue-model";
import { consumeOne,publishOne,ServiceSettings } from "../src/queue-services";

const [database,configJson,role,cut,advance] = process.argv.slice(2);
if (!database || !configJson || !["worker","publisher"].includes(role ?? "")) throw Error("Expected queue fixture arguments");
const runtime = await MongoInfrastructure.open(testSettings(database));
const config = queueSettings(JSON.parse(configJson));
if (config.localEndpoint !== (process.env.AGENTCONTEXT_TEST_STACK === "m611a" ? "http://127.0.0.1:9331" : "http://127.0.0.1:9325")) throw Error("Expected disposable emulator");
const queue = new SqsExecutionQueue(config);
const shutdown = new AbortController();
let atCrashBoundary = false;
async function barrier(point: string) {
  // Cut the graph and the database heartbeat between transactions. A different incidental open
  // transaction can otherwise survive SIGKILL until MongoDB expires it, masking the named cut.
  const heartbeatAtRest = point === "after-lease-renewal" && atCrashBoundary;
  if (point !== cut && !heartbeatAtRest) return;
  if (point === cut) atCrashBoundary = true;
  const resumed = once(process,"message");
  process.send?.({ point: heartbeatAtRest ? "heartbeat-at-rest" : point });
  await resumed;
}
const execution = composeExecution(runtime,Number(advance),barrier);
const events: string[] = [];
const report = (name: string,fields?: { classification?: string }) => {
  events.push(name);
  if (fields?.classification) events.push(name+"-"+fields.classification);
  if (name === "lease_renewed" || name === "visibility_renewed") process.send?.({ event: name });
};
const deps = { config: ServiceSettings.parse({ leaseMs: 1000,renewMs: 250,visibilitySeconds: 2,visibilityRenewMs: 400,publisherClaimMs: 1000 }),
  execution,runtime,queue,identity: role+"-"+randomUUID(),random: () => 0.5,event: report,barrier,outbox: new MongoExecutionOutbox(runtime,execution.clock) };
try {
  const handled = role === "publisher" ? await publishOne(deps) : await consumeOne(deps,shutdown.signal);
  process.send?.({ handled,events });
} finally { queue.close(); await runtime.close(); process.disconnect?.(); }
