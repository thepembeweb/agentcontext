import { randomBytes,randomUUID } from "node:crypto";
import { MongoCredentialLifecycle,MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { loadKeyring,mongoAdministration,mongoInspection,vaultAccess } from "@agentcontext/adapters-mongodb/secrets";
import { SecretFailure } from "@agentcontext/credential-management";
import { credentialPermission } from "../src/permission";
import { clock,identities,seedCredentialActors,value } from "./fixture";

const uri = process.env.MONGODB_URI;
if (!uri || !uri.includes("@127.0.0.1:")) throw Error("Expected disposable local database");
const runtime = await MongoInfrastructure.open({ uri,database: "synthetic",environment: "test" });
try {
  const { actor,binding } = identities(runtime.db.databaseName);
  const ids = { next: () => randomUUID() }, inspector = mongoInspection(runtime.db,"isolation");
  if (process.argv[2] === "seed") {
    await seedCredentialActors(runtime);
    const keys = await loadKeyring({ directory: process.env.SECRET_KEY_DIRECTORY,active: "fixture-v1",retained: [] });
    const service = new MongoCredentialLifecycle(runtime,clock,ids,credentialPermission(clock),randomBytes(32),"mongodb",async () => vaultAccess("isolation",keys));
    const writer = mongoAdministration(runtime,"isolation",keys,clock);
    try {
      await service.submit(actor,binding,{ connectorId: binding.connectorId,operationId: "interrupted",expiresAt: null,expectedRevision: 0 },
        value(),{ async store(...args) { await writer.store(...args); throw new SecretFailure("unknown-outcome"); } },inspector);
      throw Error("Expected unknown acknowledgement");
    } catch (e) { if (!(e instanceof SecretFailure) || e.code !== "unknown-outcome") throw e; }
  } else {
    if (process.env.SECRET_KEY_DIRECTORY || process.env.CREDENTIAL_RECEIPT_KEY) throw Error("Unexpected key capability");
    const service = new MongoCredentialLifecycle(runtime,clock,ids,credentialPermission(clock),undefined,"mongodb");
    if (await service.reconcile(actor,binding,"interrupted",inspector) !== "stored") throw Error("Expected stored");
    if ((await service.inspect(actor,binding,"interrupted")).state !== "stored") throw Error("Missing evidence");
  }
  console.log("scope-pass");
} catch { process.exitCode = 1; }
finally { await runtime.close(); }
