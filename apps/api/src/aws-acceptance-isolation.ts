import { stat } from "node:fs/promises";
import { request } from "node:http";
import { createRequire } from "node:module";
import type { MongoInfrastructure } from "@agentcontext/adapters-mongodb";

const blockedCollections = ["secret_material","secret_vault","secret_vault_fence","secret_material_metadata"];

export async function probeOrdinaryAwsIsolation(runtime: MongoInfrastructure,socketPath: string) {
  const files = ["/run/worker","/var/lib/acceptance","/run/aws","/run/vault"];
  const missingMounts = await Promise.all(files.map(async path => {
    try { await stat(path); return false; }
    catch (error) { return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"; }
  }));
  const resolve = createRequire(new URL("../../credential-worker/package.json",import.meta.url)).resolve;
  const missingSdk = ["client-sts","client-lambda","client-cloudwatch","client-cloudwatch-logs","client-secrets-manager"].every(name => {
    try { resolve("@aws-sdk/"+name); return false; }
    catch (error) { return typeof error === "object" && error !== null && "code" in error && error.code === "MODULE_NOT_FOUND"; }
  });
  const AWSVariablesAbsent = Object.keys(process.env).every(name => ![
    "AWS_ACCESS_KEY_ID","AWS_SECRET_ACCESS_KEY","AWS_SESSION_TOKEN","AWS_PROFILE","AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI","AWS_CONTAINER_CREDENTIALS_FULL_URI","AWS_VERIFICATION_CREDENTIAL_FILE",
    "SECRET_KEY_DIRECTORY","CREDENTIAL_RECEIPT_KEY"
  ].includes(name));
  const collections: { collection: string; denied: boolean }[] = [];
  for (const collection of blockedCollections) {
    try {
      await runtime.db.collection(collection).findOne({ isolationProbe: "m68e-synthetic-canary" },{ projection: { _id: 1 },timeoutMS: 2_000 });
      collections.push({ collection,denied: false });
    } catch (error) {
      collections.push({ collection,denied: typeof error === "object" && error !== null && "code" in error && error.code === 13 });
    }
  }
  const channel = await new Promise<"denied" | "inconclusive" | "not-running">(done => {
    const call = request({ method: "POST",socketPath,path: "/internal/aws/read",signal: AbortSignal.timeout(2_000),agent: false },reply => {
      reply.resume();
      done(reply.statusCode === 404 ? "denied" : "inconclusive");
    });
    call.once("error",error => {
      const code = Reflect.get(error,"code");
      done(code === "ENOENT" || code === "ECONNREFUSED" ? "not-running" : "inconclusive");
    });
    call.end();
  });
  return { mode: "ordinary-isolation", noProtectedMounts: missingMounts.every(Boolean),missingSdk,AWSVariablesAbsent,
    collections,channel,observed: missingMounts.every(Boolean) && missingSdk && AWSVariablesAbsent &&
      collections.every(probe => probe.denied) && channel !== "inconclusive" };
}
