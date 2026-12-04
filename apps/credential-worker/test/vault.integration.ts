import { execFileSync,fork,spawnSync } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { chmod,copyFile,mkdtemp,readFile,rmdir,unlink,writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { expect,it } from "vitest";
import { applyMigrations,verifyFoundation,MongoCredentialLifecycle } from "@agentcontext/adapters-mongodb";
import { configureVault,keyring,loadKeyring,mongoAdministration,mongoInspection,mongoKeyMaintenance,mongoResolution,mongoRetirement,vaultAccess,verifyProviderCompatibility } from "@agentcontext/adapters-mongodb/secrets";
import { mongoReference,SecretFailure,versionReference } from "@agentcontext/credential-management";
import { secretResolution as awsReader } from "@agentcontext/adapters-secrets-manager";
import { storageConformance } from "../../../packages/adapters-secrets-manager/test/conformance";
import { testDatabase } from "../../../packages/adapters-mongodb/test/database";
import { aws,clock,openChild,openFixture,target,value } from "./fixture";
import { composeStorage } from "../src/provider";
import { credentialPermission } from "../src/permission";

it("admits only the selected provider, rejects wrong keys/categories and recovers duplicate writes",async () => {
  const f = await openFixture(clock,false);
  try {
    const keys = keyring("v1",new Map([["v1",randomBytes(32)]])),db = f.db;
    await configureVault(f.runtime,"test",keys,clock,"initialize",keys.active);
    const config = await composeStorage(f.runtime,{ SECRET_DEPLOYMENT_ID: "test" },clock);
    expect(config.provider).toBe("mongodb");
    await expect(config.writer()).rejects.toThrow("invalid-configuration");
    expect(await f.db.collection("secret_material").countDocuments()).toBe(0);
    const writer = mongoAdministration(f.runtime,"test",keys,clock),reader = mongoResolution(db,"test",keys),inspector = config.inspector();
    const first = await storageConformance(f.database,writer,reader,inspector,"mongodb");
    const ref = mongoReference.parse(versionReference(f.binding,"exact","mongodb")), material = value();
    const cmd = structuredClone(ref),copy = structuredClone(material);
    const submitted = writer.store(cmd,copy,true);
    Object.assign(cmd,{ store: "secrets-manager",organisationId: "changed",versionId: first.versionId });
    Object.assign(copy,{ privateKey: "changed",authentication: "managed-role" });
    await submitted;
    const read = reader.readExact(ref,material.authentication);
    await expect(read.then(v => JSON.stringify(v)===JSON.stringify(material))).resolves.toBe(true);
    await writer.store(ref,material,true);
    await expect(writer.store(ref,value(),true)).rejects.toThrow("conflict");
    await expect(reader.readExact(ref,"workspace-role")).rejects.toThrow("unsupported-state");
    const legacy = versionReference(f.binding,"exact","aws-secrets-manager");
    await expect(reader.readExact(legacy,material.authentication)).rejects.toThrow("invalid-request");
    const awsPort = awsReader(aws);
    try { await expect(awsPort.readExact(ref,material.authentication)).rejects.toThrow("invalid-request"); }
    finally { awsPort.close(); }
    const raw = await db.collection("secret_material").findOne(ref);
    expect(raw && !JSON.stringify(raw).includes(material.privateKey)).toBe(true);
    await db.collection("secret_material").updateOne(ref,{ $set: { "payload.tag": randomBytes(16).toString("base64url") } });
    await expect(reader.readExact(ref,material.authentication)).rejects.toThrow("unsupported-state");
    expect(await inspector.inspect(ref)).toBe("present");
    const offline = await openChild(f.database);
    const unavailable = mongoResolution(offline.db,"test",keys);
    await offline.close();
    await expect(unavailable.readExact(ref,material.authentication)).rejects.toThrow("unavailable");
  } finally { await f.close(); }
});

it("upgrades populated 007 twice, preserving legacy references and every pre-existing document",async () => {
  const f = await openFixture(clock,false), awsStore = await composeStorage(f.runtime,{ SECRET_MANAGEMENT_PROVIDER: "aws-secrets-manager",
    CREDENTIAL_PROVIDER_MODE: "local-test",CREDENTIAL_REGION: "us-east-1",CREDENTIAL_AWS_ACCOUNT: "123456789012",CREDENTIAL_NAMESPACE: "test" },clock);
  const writer = await awsStore.writer(), inspector = awsStore.inspector(),reader = await awsStore.reader(),retire = awsStore.retirement();
  const service = new MongoCredentialLifecycle(f.runtime,clock,{ next: () => randomBytes(16).toString("hex") },
    credentialPermission(clock),randomBytes(32),"aws-secrets-manager");
  try {
    await service.submit(f.actor,f.binding,{ operationId: "legacy",connectorId: f.binding.connectorId,expiresAt: null,expectedRevision: 0 },value(),writer,inspector);
    await service.verify(f.actor,f.binding,"legacy",reader,{ verify: async challenge => ({ challenge,scope: "installation",targets: [target] }) });
    await service.activate(f.actor,f.binding,"legacy");
    await f.db.collection("secret_material_metadata").drop();
    await f.db.collection("secret_material").drop();
    await f.db.collection("secret_vault").drop();
    await f.db.collection("secret_vault_fence").drop();
    await f.db.collection("aws_connector_setups").drop();
    const registry = f.db.collection<{ _id: string; applied: {version: number}[] }>("schema_control");
    await registry.deleteOne({ _id: "credential-storage" });
    await registry.updateOne({ _id: "registry" },{ $pull: { applied: { version: { $gte: 8 } } } });
    const tables = (await f.db.listCollections().toArray()).map(c => c.name).filter(n => n !== "schema_control" && !n.startsWith("system."));
    const snapshot = () => Promise.all(tables.map(n => f.db.collection(n).find({}).sort({ _id: 1 }).toArray()));
    const before = await snapshot();
    await applyMigrations(f.runtime,clock);
    const first = await registry.findOne({ _id: "registry" });
    await applyMigrations(f.runtime,clock);
    expect(await registry.findOne({ _id: "registry" })).toEqual(first);
    expect(await snapshot()).toEqual(before);
    await expect(verifyProviderCompatibility(f.db,"mongodb")).rejects.toThrow("provider-mismatch");
    await verifyProviderCompatibility(f.db,"aws-secrets-manager");
    await service.revoke(f.actor,f.binding,1,"finish"); await service.cleanup(f.actor,f.binding,2,retire);
  } finally { writer.close(); inspector.close(); reader.close(); retire.close(); await f.close(); }
},30000);

it("provisions keys exclusively, reports dependencies and resumes the bounded operator batch",async () => {
  const f = await openFixture(clock,false), directory = await mkdtemp(join(tmpdir(),"ac-vault-operator-"));
  const operator = fileURLToPath(new URL("../src/key-operator.ts",import.meta.url));
  const env = { ...process.env,SECRET_KEY_DIRECTORY: directory,SECRET_ACTIVE_KEY_ID: "new-key",SECRET_RETAINED_KEY_IDS: "old-key",
    SECRET_DEPLOYMENT_ID: "test",SECRET_MANAGEMENT_PROVIDER: "mongodb",CREDENTIAL_PROVIDER_MODE: "local-test",MONGODB_DATABASE: f.database,
    MONGODB_URI: "mongodb://127.0.0.1:27171/?replicaSet=acrs&directConnection=true" };
  const run = (command: string,id: string) => {
    const child = spawnSync(process.execPath,["--import","tsx",operator,command,id],{ env,encoding: "utf8",windowsHide: true });
    return { status: child.status,result: child.status === 0 ? JSON.parse(child.stdout) : null };
  };
  try {
    expect(run("rewrap","old-key").status).toBe(1);
    for (const id of ["old-key","new-key"]) expect(run("generate",id)).toEqual({ status: 0,result: { generatedKeyId: id } });
    expect(run("generate","old-key").status).toBe(1);
    const ring = await loadKeyring({ directory,active: "old-key",retained: [] });
    const ref = versionReference(f.binding,"batch","mongodb"),canary = value();
    env.SECRET_ACTIVE_KEY_ID = "old-key"; Reflect.deleteProperty(env,"SECRET_RETAINED_KEY_IDS");
    expect(run("initialize","old-key").result).toMatchObject({ revision: 1 });
    expect(run("status","old-key").result).toMatchObject({ configuration: "ready" });
    await mongoAdministration(f.runtime,"test",ring,clock).store(ref,canary,true);
    env.SECRET_RETAINED_KEY_IDS = "new-key";
    expect(run("register","new-key").result).toMatchObject({ revision: 2 });
    expect(run("activate-key","new-key").result).toMatchObject({ revision: 3 });
    env.SECRET_ACTIVE_KEY_ID = "new-key"; env.SECRET_RETAINED_KEY_IDS = "old-key";
    expect(run("dependencies","old-key").result).toEqual({ keyId: "old-key",dependentVersions: 1 });
    expect(run("rewrap","old-key").result).toEqual({ processed: 1,remaining: 0,activeKeyId: "new-key" });
    expect(run("rewrap","old-key").result).toEqual({ processed: 0,remaining: 0,activeKeyId: "new-key" });
    expect(run("usage","old-key").result).toMatchObject({ state: "retained",dependentVersions: 0 });
    expect(run("retire-key","old-key").result).toMatchObject({ revision: 4 });
    const newRing = await loadKeyring({ directory,active: "new-key",retained: [] });
    const exact = await mongoResolution(f.db,"test",newRing).readExact(ref,canary.authentication);
    expect(JSON.stringify(exact) === JSON.stringify(canary)).toBe(true);
  } finally {
    await f.close();
    for (const id of ["old-key","new-key"]) {
      await chmod(join(directory,id),0o600).catch(() => {}); await unlink(join(directory,id)).catch(() => {});
    }
    await rmdir(directory);
  }
},60000);

it("resumes interrupted and concurrent KEK rewrap and restores a real database archive with separately restored keys",async () => {
  const f = await openFixture(clock,false), restored = await testDatabase(false), directory = await mkdtemp(join(tmpdir(),"ac-keys-"));
  const backupDir = await mkdtemp(join(tmpdir(),"ac-restored-keys-"));
  const ids = ["fixture-v1","fixture-v2"];
  try {
    for (const id of ids) await writeFile(join(directory,id),randomBytes(32),{ flag: "wx",mode: 0o400 });
    const old = await loadKeyring({ directory,active: ids[0],retained: [] });
    const next = await loadKeyring({ directory,active: ids[1],retained: [ids[0]] });
    await configureVault(f.runtime,"test",old,clock,"initialize",old.active);
    const writer = mongoAdministration(f.runtime,"test",old,clock),reader = mongoResolution(f.db,"test",old);
    const service = new MongoCredentialLifecycle(f.runtime,clock,{ next: () => randomBytes(16).toString("hex") },credentialPermission(clock),randomBytes(32),"mongodb",async () => vaultAccess("test",old));
    const first = mongoReference.parse(versionReference(f.binding,"first","mongodb")), second = mongoReference.parse(versionReference(f.binding,"second","mongodb"));
    const canary = value();
    await service.submit(f.actor,f.binding,{ operationId: "first",expectedRevision: 0,connectorId: f.binding.connectorId,expiresAt: null },canary,writer,mongoInspection(f.db,"test"));
    await service.verify(f.actor,f.binding,"first",reader,{ verify: async challenge => ({ challenge,scope: "installation",targets: [target] }) });
    await expect(service.cleanup(f.actor,f.binding,0,mongoRetirement(f.db,"test"))).rejects.toThrow();
    await service.activate(f.actor,f.binding,"first");
    await expect(service.cleanup(f.actor,f.binding,1,mongoRetirement(f.db,"test"))).rejects.toThrow();
    await writer.store(second,value(),false);
    await expect(verifyProviderCompatibility(f.db,"aws-secrets-manager")).rejects.toThrow("provider-mismatch");
    const staging = await loadKeyring({ directory,active: ids[0],retained: [ids[1]] });
    await configureVault(f.runtime,"test",staging,clock,"register",next.active);
    await configureVault(f.runtime,"test",staging,clock,"activate-key",next.active);
    const rotate = mongoKeyMaintenance(f.runtime,"test",next);
    expect(await rotate.dependencies("fixture-v1")).toBe(2);
    const original = await f.db.collection("secret_material").findOne(first);
    const child = fork(new URL("./rewrap-child.ts",import.meta.url),[f.database],{ execArgv: ["--import","tsx"],stdio: ["ignore","ignore","inherit","ipc"],
      env: { ...process.env,SECRET_KEY_DIRECTORY: directory,SECRET_ACTIVE_KEY_ID: ids[1],SECRET_RETAINED_KEY_IDS: ids[0] } });
    const closed = once(child,"exit");
    try { expect(await Promise.race([once(child,"message").then(([m]) => m),closed.then(() => "early-exit")])).toBe("updated"); }
    finally { child.kill(); await closed; }
    expect(await rotate.rewrap({ ref: first,from: "fixture-v1",to: "fixture-v2",revision: 1 })).toBe("already-rewrapped");
    expect((await f.db.collection("secret_material").findOne(first))?.payload).toEqual(original?.payload);
    const command = { ref: structuredClone(second),from: "fixture-v1",to: "fixture-v2",revision: 1 };
    const other = await openChild(f.database);
    const race = Promise.allSettled([rotate.rewrap(command),mongoKeyMaintenance(other,"test",next).rewrap(command)]).finally(() => other.close());
    Object.assign(command,{ revision: 9,from: "altered",to: "altered" }); command.ref.versionId = first.versionId;
    const results = await race;
    expect(results.some(r => r.status === "fulfilled")).toBe(true);
    expect(results.every(r => r.status === "fulfilled" || r.reason instanceof SecretFailure && r.reason.code==="conflict")).toBe(true);
    expect(await rotate.dependencies("fixture-v1")).toBe(0);
    expect(await rotate.dependencies("fixture-v2")).toBe(2);
    await mongoAdministration(f.runtime,"test",next,clock).store(mongoReference.parse(versionReference(f.binding,"third","mongodb")),value(),false);
    expect(await rotate.dependencies("fixture-v2")).toBe(3);
    const container = execFileSync("docker",["compose","-p","agentcontext-m611a","-f","compose.secrets.yml","ps","-q","mongodb"],
      { cwd: new URL("../../../",import.meta.url),encoding: "utf8",windowsHide: true }).trim();
    const dump = execFileSync("docker",["exec",container,"mongodump","--quiet","--port","27171","--db",f.database,"--archive"],{ windowsHide: true });
    expect(dump.includes(Buffer.from(canary.privateKey))).toBe(false);
    for (const id of ids) {
      const bytes = await readFile(join(directory,id));
      try { expect([bytes,Buffer.from(bytes.toString("hex")),Buffer.from(bytes.toString("base64url"))].some(v => dump.includes(v))).toBe(false); }
      finally { bytes.fill(0); }
    }
    execFileSync("docker",["exec","-i",container,"mongorestore","--quiet","--port","27171","--archive","--nsFrom",f.database+".*","--nsTo",restored.database+".*"],{ input: dump,windowsHide: true });
    await verifyFoundation(restored.db);
    const restoredService = new MongoCredentialLifecycle(restored.runtime,clock,{ next: () => "unused" },credentialPermission(clock),undefined,"mongodb");
    const authority = await restoredService.active(f.actor,f.binding,{ ...target,purpose: "interactive",credentialVersion: 1 });
    expect(authority.reference).toEqual(first);
    await expect(loadKeyring({ directory: backupDir,active: ids[1],retained: [] })).rejects.toThrow("invalid-configuration");
    await copyFile(join(directory,"fixture-v2"),join(backupDir,"fixture-v2"));
    const restoredKeys = await loadKeyring({ directory: backupDir,active: ids[1],retained: [] });
    await expect(vaultAccess("test",restoredKeys).confirm(restored.db,true)).rejects.toThrow("invalid-configuration");
    await expect(vaultAccess("other",next).confirm(restored.db,true)).rejects.toThrow("invalid-configuration");
    const wrong = keyring(ids[1]!,new Map(ids.map(id => [id,randomBytes(32)])));
    await expect(vaultAccess("test",wrong).confirm(restored.db,true)).rejects.toThrow("invalid-configuration");
    await copyFile(join(directory,"fixture-v1"),join(backupDir,"fixture-v1"));
    const complete = await loadKeyring({ directory: backupDir,active: ids[1],retained: [ids[0]] });
    await vaultAccess("test",complete).confirm(restored.db,true);
    const result = await mongoResolution(restored.db,"test",restoredKeys).readExact(authority.reference,f.binding.authentication);
    expect(JSON.stringify(result)===JSON.stringify(canary)).toBe(true);
  } finally {
    await f.close(); await restored.close();
    for (const file of ids.flatMap(id => [join(directory,id),join(backupDir,id)])) {
      await chmod(file,0o600).catch(() => {}); await unlink(file).catch(() => {});
    }
    await rmdir(directory); await rmdir(backupDir);
  }
},60000);
