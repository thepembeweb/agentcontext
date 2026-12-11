import { once } from "node:events";
import { createServer } from "node:http";
import { MongoInfrastructure, pilotMongoSettings, verifyFoundation, verifyPilotMongoIsolation } from "@agentcontext/adapters-mongodb";
import { pilotBootstrapKeyReader } from "@agentcontext/adapters-secrets-manager";
import { composeStorage } from "./provider";
import { verifyPilotVault } from "./pilot-vault";

const clock = { now: () => new Date() };

async function main() {
  const env = process.env;
  if (env.AGENTCONTEXT_PILOT !== "true" || env.CREDENTIAL_PROVIDER_MODE !== "live" || env.AGENTCONTEXT_QA_MODE !== undefined) {
    throw new Error("Missing pilot environment");
  }
  const stop = new AbortController();
  const halt = () => stop.abort();
  process.once("SIGTERM", halt);
  process.once("SIGINT", halt);
  try {
    const runtime = await MongoInfrastructure.open(pilotMongoSettings(env));
    try {
      const provider = env.SECRET_MANAGEMENT_PROVIDER;
      if (provider !== "aws-secrets-manager" && provider !== "mongodb") throw new Error("Explicit pilot provider required");
      await verifyPilotMongoIsolation(runtime.db, { workload: "credential", provider,
        expectedUsername: env.MONGODB_EXPECTED_USERNAME });
      await verifyFoundation(runtime.db);
      if (provider === "aws-secrets-manager") {
        await (await composeStorage(runtime, env, clock)).status();
      } else {
        if (!env.AWS_REGION) throw new Error("Missing pilot region");
        const reader = pilotBootstrapKeyReader(env.AWS_REGION);
        try { await verifyPilotVault(runtime.db, env, reader.read, stop.signal); }
        finally { reader.close(); }
      }

      if (stop.signal.aborted) return;
      const server = createServer((request, response) => {
        if (request.method !== "GET" || request.url !== "/readyz") return void response.writeHead(404).end();
        void runtime.db.command({ ping: 1 }, { timeoutMS: 2500 }).then(
          () => response.writeHead(200).end(), () => response.writeHead(503).end()
        );
      });
      try {
        server.listen(8080, "127.0.0.1");
        await once(server, "listening");
        console.log('{"event":"pilot_credential_ready"}');
        if (!stop.signal.aborted) await new Promise<void>(done => stop.signal.addEventListener("abort", () => done(), { once: true }));
      } finally {
        if (server.listening) await new Promise<void>(done => server.close(() => done()));
      }
    } finally { await runtime.close(); }
  } finally {
    process.off("SIGINT", halt);
    process.off("SIGTERM", halt);
  }
}

void main().catch(() => { console.error('{"event":"pilot_credential_failed"}'); process.exitCode = 1; });
