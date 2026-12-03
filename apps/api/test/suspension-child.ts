import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { jiraCreate } from "@agentcontext/domain";
import { modelId } from "@agentcontext/adapters-openai";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { reconcileSuspensions,serve,ServiceSettings } from "../src/queue-services";

const [database,connectorId,at,cut] = process.argv.slice(2);
if (!database || !connectorId || !Number.isSafeInteger(Number(at))) throw Error("Invalid local test arguments");
const runtime = await MongoInfrastructure.open(testSettings(database));
const clock = { now: () => new Date(Number(at)) };
try {
  const events: string[] = [];
  const shutdown = new AbortController();
  // Killing a process inside a Mongo transaction can leave its writes locked until the server
  // expires the session transaction. Use the production supervised retry loop on restart.
  const step = () => reconcileSuspensions({ runtime,execution: { clock,ids: { next: () => randomUUID() },modelId,providerId: "openai",ceilings: { maxSteps: 12,maxToolInvocations: 8,maxRetries: 1,maxDurationMs: 120000 },
    jira: { connectorId,projectKey: "CHECKOUT",provider: { id: jiraCreate.adapterId,kind: "write",guarantee: jiraCreate.effect,capability: jiraCreate.capability } } },
    config: ServiceSettings.parse({ suspensionCandidates: 1,suspensionClaimMs: 1000 }),event: (name,f) => events.push(f?.classification ?? name),
    async barrier(point: string) {
      if (cut !== point) return;
      const released = once(process,"message");
      process.send?.({ point });
      await released;
    }
  },shutdown.signal);
  await serve(1,shutdown.signal,100,async () => {
    await step();
    shutdown.abort();
    return false;
  },(name,f) => events.push(f?.classification ?? name));
  process.send?.({ events });
} finally { await runtime.close(); process.disconnect?.(); }
