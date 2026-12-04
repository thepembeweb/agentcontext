import { randomBytes } from "node:crypto";
import { open } from "node:fs/promises";
import { isAbsolute,join } from "node:path";
import { MongoInfrastructure,verifyFoundation } from "@agentcontext/adapters-mongodb";
import { configureVault,confirmDeployment,keyUsage,loadKeyring,mongoKeyMaintenance,secretRoles,validDeployment,validKeyId,vaultAccess,verifyProviderCompatibility } from "@agentcontext/adapters-mongodb/secrets";
import { configuredProvider,SecretFailure } from "@agentcontext/credential-management";
import { workerDatabase } from "./worker-settings";
import { mountSettings } from "./provider";

async function run() {
  const [command,id,...extra] = process.argv.slice(2);
  const env = process.env;
  if (command === "roles" && id === undefined && env.MONGODB_DATABASE && /^[A-Za-z][A-Za-z0-9_]{0,60}$/u.test(env.MONGODB_DATABASE)) {
    return secretRoles(env.MONGODB_DATABASE);
  }
  if (!id || !validKeyId(id) || extra.length) throw new SecretFailure("invalid-request");
  if (command === "generate") {
    if (!env.SECRET_KEY_DIRECTORY || !isAbsolute(env.SECRET_KEY_DIRECTORY)) throw new SecretFailure("invalid-configuration");
    const file = await open(join(env.SECRET_KEY_DIRECTORY,id),"wx",0o400);
    const key = randomBytes(32);
    try { await file.writeFile(key); await file.sync(); }
    finally { key.fill(0); await file.close(); }
    return { generatedKeyId: id };
  }
  if (!["initialize","register","activate-key","retire-key","status","usage","dependencies","rewrap"].includes(command ?? "")) throw new SecretFailure("invalid-request");
  const deployment = env.SECRET_DEPLOYMENT_ID;
  if (!validDeployment(deployment) || !deployment || configuredProvider(env.SECRET_MANAGEMENT_PROVIDER) !== "mongodb") throw new SecretFailure("invalid-configuration");
  const runtime = await MongoInfrastructure.open(workerDatabase(env));
  try {
    await verifyFoundation(runtime.db);
    if (command === "initialize") await verifyProviderCompatibility(runtime.db,"mongodb");
    else await confirmDeployment(runtime.db,deployment);
    const keys = await loadKeyring(mountSettings(env));
    const clock = { now: () => new Date() };
    if (command === "initialize" || command === "register" || command === "activate-key" || command === "retire-key") {
      return await configureVault(runtime,deployment,keys,clock,command,id);
    }
    if (command === "usage") return await keyUsage(runtime.db,deployment,keys,clock,id,env.SECRET_ESTIMATED_WRAP_ATTEMPTS);
    await vaultAccess(deployment,keys).confirm(runtime.db,true);
    if (command === "status") {
      if (keys.active !== id) throw new SecretFailure("invalid-configuration");
      return { configuration: "ready",deployment,activeKeyId: id };
    }
    const maintenance = mongoKeyMaintenance(runtime,deployment,keys);
    if (command === "dependencies") return { keyId: id,dependentVersions: await maintenance.dependencies(id) };
    const processed = await maintenance.rewrapBatch(id);
    return { processed,remaining: await maintenance.dependencies(id),activeKeyId: keys.active };
  } finally { await runtime.close(); }
}
run().then(value => console.log(JSON.stringify(value))).catch(error => {
  console.error(error instanceof SecretFailure ? error.code : "key-operation-failed");
  process.exitCode = 1;
});
