import { configureVault,loadKeyring } from "@agentcontext/adapters-mongodb/secrets";
import { composeStorage,mountSettings } from "../src/provider";
import { clock,identities,lifecycle,openChild,target } from "./fixture";
const [database,action] = process.argv.slice(2);
if (!database) throw Error("Missing disposable namespace");
const runtime = await openChild(database);
try {
  const env = { ...process.env,SECRET_MANAGEMENT_PROVIDER: "mongodb" };
  if (action === "register") {
    await configureVault(runtime,"test",await loadKeyring(mountSettings(env)),clock,"register","v2");
    process.send?.("committed");
    await new Promise<never>(() => {});
  } else {
    const storage = await composeStorage(runtime,env,clock);
    await storage.status();
    const { actor,binding } = identities(database);
    const authority = await lifecycle(runtime).active(actor,binding,{ ...target,purpose: "interactive",credentialVersion: 1 });
    const reader = await storage.reader();
    const material = await reader.readExact(authority.reference,binding.authentication);
    if (material.authentication !== binding.authentication) throw Error("Read denied");
    console.log("ready-and-resolved");
  }
} catch { console.error("configuration-denied"); process.exitCode = 1; }
finally { await runtime.close(); }
