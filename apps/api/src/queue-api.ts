import { rejectQaMode } from "./qa-environment";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { settings,MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { openDurableIam } from "./durable-iam";
import type { DurableExecutionDependencies } from "./durable-execution";

async function main() {
  rejectQaMode(process.env);
  const env = process.env;
  if (!env.WORKER_COMPOSITION || !env.AGENTCONTEXT_ORGANISATION_ID || !env.AGENTCONTEXT_API_ORIGIN) throw Error("Missing API configuration");
  const origin = new URL(env.AGENTCONTEXT_API_ORIGIN);
  const config = settings({ uri: env.MONGODB_URI,database: env.MONGODB_DATABASE,environment: env.MONGODB_ENVIRONMENT });
  const runtime = await MongoInfrastructure.open(config);
  try {
    const module = await import(pathToFileURL(resolve(env.WORKER_COMPOSITION)).href);
    const execution: DurableExecutionDependencies = await module.composeExecution(runtime);
    const host = await openDurableIam(config,{ organisationId: env.AGENTCONTEXT_ORGANISATION_ID,
      origin: origin.origin,clock: execution.clock,execution });
    try {
      await host.app.listen({ port: Number(env.PORT ?? 3015),host: "127.0.0.1" });
      console.log('{"event":"durable_api_ready"}');
      await new Promise<void>(done => { process.once("SIGINT",done); process.once("SIGTERM",done); });
    } finally { await host.close(); }
  } finally { await runtime.close(); }
}
void main().catch(() => { console.error('{"event":"durable_api_failed"}'); process.exitCode = 1; });
