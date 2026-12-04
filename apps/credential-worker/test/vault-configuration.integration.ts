import { execFile,fork } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { randomBytes,randomUUID } from "node:crypto";
import { chmod,mkdtemp,rmdir,unlink,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect,it } from "vitest";
import { MongoCredentialLifecycle,MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { configureVault,keyring,keyUsage,loadKeyring,mongoAdministration,mongoInspection,mongoKeyMaintenance,mongoResolution,vaultAccess } from "@agentcontext/adapters-mongodb/secrets";
import { versionReference } from "@agentcontext/credential-management";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { composeStorage } from "../src/provider";
import { credentialPermission } from "../src/permission";
import { clock,openChild,openFixture,target,value } from "./fixture";

const command = (connectorId: string,operationId: string,expectedRevision: number) => ({ connectorId,operationId,expectedRevision,expiresAt: null });
const verifier = { verify: async (challenge: Parameters<import("@agentcontext/adapters-mongodb").CredentialVerifier["verify"]>[0]) =>
  ({ challenge,scope: "installation" as const,targets: [target] }) };

it.each([true,false])("serializes independent first provisioners, compatible=%s",async compatible => {
  const f = await openFixture(clock,false), other = await openChild(f.database), bytes = randomBytes(32);
  const a = keyring("v1",new Map([["v1",bytes]])), b = keyring("v1",new Map([["v1",compatible ? Buffer.from(bytes) : randomBytes(32)]]));
  try {
    const race = await Promise.allSettled([configureVault(f.runtime,"test",a,clock,"initialize","v1"),
      configureVault(other,"test",b,clock,"initialize","v1")]);
    expect(race.filter(r => r.status === "fulfilled")).toHaveLength(compatible ? 2 : 1);
    const confirmations = await Promise.allSettled([vaultAccess("test",a).confirm(f.db,true),vaultAccess("test",b).confirm(other.db,true)]);
    expect(confirmations.map(r => r.status)).toEqual(race.map(r => r.status));
    expect(await f.db.collection("secret_vault").countDocuments({ deployment: "test",revision: 1 })).toBe(1);
    expect(await f.db.collection("secret_vault_fence").countDocuments()).toBe(1);
    expect(await f.db.collection("schema_control").countDocuments({ store: "mongodb" })).toBe(1);
  } finally { await other.close(); await f.close(); }
});

it("preserves the active credential and blocks incompatible admission, activation and late storage through rotation",async () => {
  const f = await openFixture(clock,false), second = await openChild(f.database), receipt = randomBytes(32);
  const original = randomBytes(32), next = randomBytes(32);
  const old = keyring("v1",new Map([["v1",original]])), wrong = keyring("v1",new Map([["v1",randomBytes(32)]]));
  const entries = new Map([["v1",original],["v2",next]]), staged = keyring("v1",entries), rotated = keyring("v2",entries);
  const service = (runtime: MongoInfrastructure,deployment: string,keys: typeof old) => new MongoCredentialLifecycle(runtime,clock,
    { next: () => randomUUID() },credentialPermission(clock),receipt,"mongodb",async () => vaultAccess(deployment,keys));
  const admin = service(f.runtime,"test",old), reader = mongoResolution(second.db,"test",old);
  const writer = mongoAdministration(f.runtime,"test",old,clock), inspector = mongoInspection(second.db,"test");
  const { actor,binding } = f, initial = value();
  const snapshot = async () => {
    const pointer = await f.db.collection("connector_credentials").findOne({},{ projection: { _id: 0,revision: 1,activeVersion: 1 } });
    return { pointer,versions: await f.db.collection("connector_credential_versions").countDocuments(),
      operations: await f.db.collection("connector_credential_operations").countDocuments(),material: await f.db.collection("secret_material").countDocuments(),
      audit: await f.db.collection("audit_events").countDocuments(),vaults: await f.db.collection("secret_vault").countDocuments() };
  };
  try {
    await configureVault(f.runtime,"test",old,clock,"initialize","v1");
    await admin.submit(actor,binding,command(binding.connectorId,"first",0),initial,writer,inspector);
    await admin.verify(actor,binding,"first",reader,verifier); await admin.activate(actor,binding,"first");
    const before = await snapshot(), active = await admin.active(actor,binding,{ ...target,purpose: "interactive",credentialVersion: 1 });
    let entered = 0;
    for (const [deployment,keys] of [["test",wrong],["other",old],["test",rotated]] as const) {
      const incompatible = service(second,deployment,keys);
      await expect(vaultAccess(deployment,keys).confirm(second.db,true)).rejects.toThrow("invalid-configuration");
      await expect(incompatible.submit(actor,binding,command(binding.connectorId,"denied",1),value(),{ async store() { entered++; } },inspector)).rejects.toThrow();
      await expect(incompatible.activate(actor,binding,"first")).rejects.toThrow();
      expect(await snapshot()).toEqual(before);
    }
    expect(entered).toBe(0);
    expect(JSON.stringify(await reader.readExact(active.reference,binding.authentication))===JSON.stringify(initial)).toBe(true);
    console.log("Denied 3 incompatible admissions; protected storage entries 0; unchanged",JSON.stringify(before));
    const compatible = service(second,"test",old);
    await compatible.submit(actor,binding,command(binding.connectorId,"replacement",1),value(),writer,inspector);
    await compatible.verify(actor,binding,"replacement",reader,verifier);
    await expect(service(second,"test",wrong).activate(actor,binding,"replacement")).rejects.toThrow();
    expect((await snapshot()).pointer).toEqual(before.pointer);
    let release!: () => void, pending!: () => void;
    const held = new Promise<void>(done => { pending = done; }), resume = new Promise<void>(done => { release = done; });
    const late = admin.submit(actor,binding,command(binding.connectorId,"late",1),value(),{
      async store(...args) { pending(); await resume; return writer.store(...args); }
    },inspector);
    await held;
    try {
      await configureVault(second,"test",staged,clock,"register","v2");
      await expect(configureVault(second,"test",wrong,clock,"register","v1")).rejects.toThrow();
      await configureVault(second,"test",staged,clock,"activate-key","v2");
    } finally { release(); }
    await expect(late).rejects.toThrow();
    expect(await f.db.collection("secret_material").countDocuments({ versionId: versionReference(binding,"late","mongodb").versionId })).toBe(0);
    await expect(admin.activate(actor,binding,"replacement")).rejects.toThrow();
    const current = service(second,"test",rotated);
    await current.activate(actor,binding,"replacement");
    expect((await snapshot()).pointer?.revision).toBe(2);
    await expect(configureVault(second,"test",rotated,clock,"retire-key","v1")).rejects.toThrow();
    await current.submit(actor,binding,command(binding.connectorId,"third",2),value(),mongoAdministration(second,"test",rotated,clock),inspector);
    expect(await mongoKeyMaintenance(second,"test",rotated).rewrapBatch("v1")).toBe(2);
    expect(await configureVault(second,"test",rotated,clock,"retire-key","v1")).toMatchObject({ revision: 4 });
    const usage = await keyUsage(f.db,"test",rotated,clock,"v1","900000");
    expect(usage).toMatchObject({ dependentVersions: 0,state: "retired",estimatedWrapAttempts: 900000,reviewUsage: true });
    const alias = keyring("v2",new Map([["v2",next],["alias",original]]));
    await expect(configureVault(second,"test",alias,clock,"register","alias")).rejects.toThrow();
    const vault = await f.db.collection("secret_vault").findOne({});
    for (const table of await f.db.listCollections({},{ nameOnly: true }).toArray()) {
      const records = JSON.stringify(await f.db.collection(table.name).find({}).toArray());
      const forbidden = [initial.privateKey,...[original,next].flatMap(k => [k.toString("hex"),k.toString("base64"),k.toString("base64url")])];
      if (table.name !== "secret_vault") forbidden.push(...vault!.keys.map((k: {confirmation: string}) => k.confirmation));
      expect(forbidden.some(s => records.includes(s))).toBe(false);
    }
  } finally { await second.close(); await f.close(); }
},30000);

it("confirms restart, ambiguous initialization and interrupted registration using independently mounted keys",async () => {
  const f = await openFixture(clock,false), dir = await mkdtemp(join(tmpdir(),"ac-config-")), bad = await mkdtemp(join(tmpdir(),"ac-wrong-"));
  const v1 = randomBytes(32), v2 = randomBytes(32), old = keyring("v1",new Map([["v1",v1]]));
  const cfg = { ...testSettings(f.database),appName: "vault-ambiguous-init",retries: 0 };
  const events: string[] = [];
  const origin = await MongoInfrastructure.open(cfg,e => events.push(e.result));
  const childPath = fileURLToPath(new URL("./vault-restart-child.ts",import.meta.url));
  const env = { ...process.env,AGENTCONTEXT_SECRET_TEST_PROVIDER: "mongodb",SECRET_DEPLOYMENT_ID: "test",SECRET_ACTIVE_KEY_ID: "v1",
    SECRET_KEY_DIRECTORY: dir };
  try {
    await writeFile(join(dir,"v1"),v1,{ mode: 0o400 }); await writeFile(join(dir,"v2"),v2,{ mode: 0o400 });
    await writeFile(join(bad,"v1"),randomBytes(32),{ mode: 0o400 });
    await f.db.admin().command({ configureFailPoint: "failCommand",mode: { times: 1 },data: { failCommands: ["commitTransaction"],
      appName: cfg.appName,writeConcernError: { code: 64,errmsg: "synthetic acknowledgement" },errorLabels: ["UnknownTransactionCommitResult"] } });
    const initialization = configureVault(origin,"test",old,clock,"initialize","v1");
    v1.fill(0);
    await expect(initialization).resolves.toEqual({ revision: 1,activeKeyId: "v1" });
    expect(events).toContain("unknown_outcome");
    const mutableEnv = { ...env };
    const composing = composeStorage(f.runtime,mutableEnv,clock);
    mutableEnv.SECRET_DEPLOYMENT_ID = "changed"; mutableEnv.SECRET_KEY_DIRECTORY = bad;
    const storage = await composing;
    const service = new MongoCredentialLifecycle(f.runtime,clock,{ next: () => randomUUID() },credentialPermission(clock),randomBytes(32),"mongodb",storage.loadVault);
    await service.submit(f.actor,f.binding,command(f.binding.connectorId,"first",0),value(),await storage.writer(),storage.inspector());
    await service.verify(f.actor,f.binding,"first",await storage.reader(),verifier); await service.activate(f.actor,f.binding,"first");
    const register = fork(childPath,[f.database,"register"],{ execArgv: ["--import","tsx"],stdio: ["ignore","ignore","ignore","ipc"],
      env: { ...env,SECRET_RETAINED_KEY_IDS: "v2" } });
    const stopped = once(register,"exit");
    try { expect(await Promise.race([once(register,"message").then(([m]) => m),stopped.then(() => "exited")])).toBe("committed"); }
    finally { register.kill(); await stopped; }
    const staged = await loadKeyring({ directory: dir,active: "v1",retained: ["v2"] });
    expect(await configureVault(f.runtime,"test",staged,clock,"register","v2")).toMatchObject({ revision: 2 });
    const args = ["--import","tsx",childPath,f.database,"read"];
    const good = await promisify(execFile)(process.execPath,args,{ env,windowsHide: true });
    expect(good.stdout.trim()).toBe("ready-and-resolved");
    await expect(promisify(execFile)(process.execPath,args,{ env: { ...env,SECRET_KEY_DIRECTORY: bad },windowsHide: true })).rejects.toMatchObject({ code: 1,stderr: expect.stringContaining("configuration-denied") });
    expect(await f.db.collection("secret_vault").countDocuments({ revision: 2 })).toBe(1);
  } finally {
    await f.db.admin().command({ configureFailPoint: "failCommand",mode: "off" }); await origin.close(); await f.close();
    for (const file of [join(dir,"v1"),join(dir,"v2"),join(bad,"v1")]) { await chmod(file,0o600); await unlink(file); }
    await rmdir(dir); await rmdir(bad);
  }
},30000);
