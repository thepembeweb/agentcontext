import { pilotMongoSettings } from "@agentcontext/adapters-mongodb";
import { openDurableIam } from "./durable-iam";
import { rejectQaMode } from "./qa-environment";

async function main() {
  rejectQaMode(process.env);
  const { AGENTCONTEXT_ORGANISATION_ID: organisationId, AGENTCONTEXT_API_ORIGIN: origin } = process.env;
  if (process.env.AGENTCONTEXT_PILOT !== "true" || !organisationId || !origin) throw new Error("Missing pilot environment");
  const stop = new AbortController();
  const halt = () => stop.abort();
  process.once("SIGTERM", halt);
  process.once("SIGINT", halt);
  try {
    const host = await openDurableIam(pilotMongoSettings(process.env), { organisationId, origin, pilotIngress: true });
    try {
      if (stop.signal.aborted) return;
      await host.app.listen({ host: "0.0.0.0", port: 8080 });
      console.log('{"event":"pilot_api_ready"}');
      if (!stop.signal.aborted) await new Promise<void>(done => stop.signal.addEventListener("abort", () => done(), { once: true }));
    } finally { await host.close(); }
  } finally {
    process.off("SIGTERM", halt);
    process.off("SIGINT", halt);
  }
}

void main().catch(() => { console.error('{"event":"pilot_api_failed"}'); process.exitCode = 1; });
