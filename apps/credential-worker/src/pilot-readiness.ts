import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MongoInfrastructure, pilotMongoSettings, verifyFoundation } from "@agentcontext/adapters-mongodb";
import { pilotBootstrapKeyReader } from "@agentcontext/adapters-secrets-manager";
import { z } from "zod";
import { composeStorage } from "./provider";

const reference = z.object({
  arn: z.string().regex(/^arn:aws:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@-]+$/u),
  version: z.string().regex(/^[A-Za-z0-9-]{32,64}$/u)
}).strict();
const keyRef = reference.extend({ id: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u) }).strict();
const clock = { now: () => new Date() };

async function checkVault(runtime: MongoInfrastructure, env: NodeJS.ProcessEnv, directory: string) {
  const keys = z.array(keyRef).min(1).max(16).parse(JSON.parse(env.PILOT_VAULT_KEYS ?? "null"));
  const receiptRef = reference.parse(JSON.parse(env.PILOT_RECEIPT_KEY ?? "null"));
  const ids = new Set(keys.map(key => key.id));
  const active = env.SECRET_ACTIVE_KEY_ID;
  if (!active || !ids.has(active) || ids.size !== keys.length || !env.AWS_REGION) throw new Error("Invalid pilot keyring");
  const reader = pilotBootstrapKeyReader(env.AWS_REGION);
  const mount: NodeJS.ProcessEnv = {
    ...env, SECRET_KEY_DIRECTORY: directory, SECRET_RETAINED_KEY_IDS: [...ids].filter(id => id !== active).join(",")
  };
  if (ids.size === 1) delete mount.SECRET_RETAINED_KEY_IDS;
  try {
    for (const entry of keys) {
      const key = await reader.read(entry);
      try { await writeFile(join(directory, entry.id), key, { mode: 0o600, flag: "wx" }); }
      finally { key.fill(0); }
    }
    const receipt = await reader.read(receiptRef);
    try { await (await composeStorage(runtime, mount, clock, receipt)).status(); }
    finally { receipt.fill(0); }
  } finally { reader.close(); }
}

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
      await verifyFoundation(runtime.db);
      if (env.SECRET_MANAGEMENT_PROVIDER === "aws-secrets-manager") {
        await (await composeStorage(runtime, env, clock)).status();
      } else if (env.SECRET_MANAGEMENT_PROVIDER === "mongodb") {
        const directory = await mkdtemp(join(tmpdir(), "pilot-keys-"));
        try { await checkVault(runtime, env, directory); }
        finally { await rm(directory, { recursive: true }); }
      } else throw new Error("Explicit pilot provider required");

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
