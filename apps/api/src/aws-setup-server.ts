import { rejectQaMode } from "./qa-environment";
import { settings } from "@agentcontext/adapters-mongodb";
import { composeAwsSetup } from "@agentcontext/credential-worker/aws-setup";
import { openDurableIam } from "./durable-iam";

// Trusted management host. Queue and execution compositions never receive its provider configuration or KEKs.
async function main() {
  rejectQaMode(process.env);
  const env = process.env;
  if (!env.AGENTCONTEXT_ORGANISATION_ID || !env.AGENTCONTEXT_API_ORIGIN) throw new Error("Missing AWS setup host configuration");
  const config = settings({ uri: env.MONGODB_URI,database: env.MONGODB_DATABASE,environment: env.MONGODB_ENVIRONMENT });
  const host = await openDurableIam(config,{ organisationId: env.AGENTCONTEXT_ORGANISATION_ID,origin: env.AGENTCONTEXT_API_ORIGIN,
    trustLoopbackProxy: env.AWS_SETUP_TRUST_LOOPBACK_PROXY === "1",composeAwsSetup: (runtime,clock,ids) => composeAwsSetup(runtime,clock,ids,env) });
  try {
    await host.app.listen({ host: "127.0.0.1",port: Number(env.PORT ?? 3001) });
    console.log('{"event":"aws_setup_api_ready"}');
    await new Promise<void>(done => { process.once("SIGINT",done); process.once("SIGTERM",done); });
  } finally { await host.close(); }
}
void main().catch(() => { console.error('{"event":"aws_setup_api_failed"}'); process.exitCode = 1; });
