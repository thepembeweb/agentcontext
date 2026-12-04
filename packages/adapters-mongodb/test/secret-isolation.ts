import { execFileSync,spawn } from "node:child_process";
import { randomBytes,randomUUID } from "node:crypto";
import { mkdtemp,writeFile,chmod,chown,unlink,rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";
import { MongoClient } from "mongodb";
import { versionReference,SecretFailure } from "@agentcontext/credential-management";
import { mongoAdministration,mongoInspection,mongoResolution,mongoRetirement,mongoKeyMaintenance,loadKeyring } from "../src/secret-provider";
import { secretRoles } from "../src/secret-roles";
import { metadataPipeline,materialView } from "../src/secret-format";

const image = "mongo:8.0.16", namespace = "ac-vault-"+randomUUID(),dbName = "synthetic";
const directory = await mkdtemp(join(tmpdir(),namespace)),password = randomBytes(32).toString("hex");
const keyFile = join(directory,"fixture-v1");
const clients: MongoClient[] = [];
const actionUid = process.getuid?.() || 10001;
const orchestrationUid = actionUid === 10002 ? 10003 : 10002;
const docker = (...args: string[]) => execFileSync("docker",args,{ encoding: "utf8",env: { ...process.env,MONGO_INITDB_ROOT_PASSWORD: password },stdio: ["ignore","pipe","pipe"],windowsHide: true }).trim();
let network = false,server = false,stage = "bootstrap";
async function probe(role: "action" | "orchestration" | "recovery",userPassword: string,ref: ReturnType<typeof versionReference>) {
  const action = role === "action";
  const args = ["run","--rm","-i","--network",namespace,"--cap-drop","ALL","--security-opt","no-new-privileges",
    "--user",action ? actionUid+":"+actionUid : orchestrationUid+":"+orchestrationUid,"--env","HOME=/tmp","--env","MONGOSH_DISABLE_TELEMETRY=1",
    ...(action ? ["--mount","type=bind,src="+keyFile+",dst=/run/vault/fixture-v1,readonly"] : []),
    "--entrypoint","mongosh",image,"--nodb","--quiet","--file","/dev/stdin"];
  const proc = spawn("docker",args,{ stdio: ["pipe","pipe","pipe"],windowsHide: true });
  let result = "";
  proc.stdout.on("data",chunk => { result += chunk; });
  proc.stderr.resume();
  const closed = new Promise<number|null>((resolve,reject) => { proc.once("error",reject); proc.once("close",resolve); });
  // Each process receives just its own SCRAM credentials. Never echo the script or connection string.
  const uri = "mongodb://"+role+":"+userPassword+"@"+namespace+":27017/"+dbName;
  proc.stdin.end(`const fs=require("fs"); const d=connect(${JSON.stringify(uri)});
    const key="/run/vault/fixture-v1"; const filter=${JSON.stringify(ref)};
    if (fs.existsSync("/var/run/docker.sock") || Object.keys(process.env).some(k=>/KEY_DIRECTORY|RECEIPT_KEY|MONGO_INITDB/.test(k))) quit(10);
    ${action ? 'if (fs.readFileSync(key).length!==32 || !d.secret_material.findOne(filter)) quit(11);' :
      `if(fs.existsSync(key)) quit(12); if(!${role === "recovery" ? "d.secret_material_metadata.findOne(filter)" : "d.workspace_modes.findOne({})"}) quit(13);
      try { d.secret_material.findOne(filter); quit(14); } catch(e) { if(e.code!==13) quit(15); }`}
    print("scope-check-passed");`);
  assert.equal(await closed,0,role+" workload probe");
  assert.equal(result.includes("scope-check-passed"),true);
}
try {
  await writeFile(keyFile,randomBytes(32),{ flag: "wx",mode: 0o400 });
  stage = "network";
  docker("network","create",namespace); network = true;
  stage = "server";
  docker("run","-d","--rm","--network",namespace,"--name",namespace,"-p","127.0.0.1::27017",
    "--tmpfs","/data/db","--tmpfs","/data/configdb",
    "-e","MONGO_INITDB_ROOT_USERNAME=fixture","-e","MONGO_INITDB_ROOT_PASSWORD",image);
  server = true;
  const port = docker("port",namespace,"27017/tcp").match(/^127\.0\.0\.1:(\d+)$/u)?.[1];
  assert.ok(port);
  const connect = (user: string,pwd: string,authDb: string) => {
    const client = new MongoClient("mongodb://127.0.0.1:"+port,{ auth: { username: user,password: pwd },authSource: authDb,
      serverSelectionTimeoutMS: 1000 });
    clients.push(client); return client.db(dbName);
  };
  stage = "admin-authentication";
  let admin;
  for (let attempt=0;;attempt++) {
    admin = connect("fixture",password,"admin");
    try { await admin.command({ ping: 1 }); break; }
    catch (error) {
      if (attempt >= 60) {
        console.error("Bootstrap ping",error instanceof Error ? error.name : "error",
          error instanceof Error && "code" in error ? error.code : "",docker("ps","-q","--filter","name="+namespace) ? "running" : "stopped");
        throw Error("Disposable authenticated fixture unavailable",{ cause: error });
      }
      await clients.pop()!.close();
      await wait(500);
    }
  }
  stage = "schema";
  await admin.createCollection("secret_material");
  stage = "schema";
  await admin.collection("secret_material").createIndex({ kekId: 1,organisationId: 1,credentialId: 1,versionId: 1 },{ name: "key_dependencies" });
  await admin.createCollection(materialView,{ viewOn: "secret_material",pipeline: metadataPipeline });
  await admin.collection("workspace_modes").insertOne({ synthetic: true });
  stage = "role-provisioning";
  const passwords = new Map<string,string>();
  for (const [role,privileges] of Object.entries(secretRoles(dbName))) {
    const pwd = randomBytes(32).toString("hex");
    await admin.command({ createRole: role,privileges,roles: [] });
    await admin.command({ createUser: role,pwd,roles: [role] });
    passwords.set(role,pwd);
  }
  const scoped = (role: string) => connect(role,passwords.get(role)!,dbName);
  stage = "key-mount";
  const keys = await loadKeyring({ directory,active: "fixture-v1",retained: [] });
  const binding = { organisationId: "fixture",provider: "github",authentication: "github-installation",
    originId: "install",workspaceId: null,ownerId: null,connectorId: "connector" } as const;
  const ref = versionReference(binding,"operation","mongodb");
  const canary = { authentication: binding.authentication,privateKey: randomBytes(32).toString("hex") };
  stage = "scoped-write";
  await mongoAdministration(scoped("administration"),"isolation",keys,{ now: () => new Date(0) }).store(ref,canary,true);
  stage = "scoped-read";
  const reader = mongoResolution(scoped("action"),"isolation",keys);
  assert.equal(JSON.stringify(await reader.readExact(ref,binding.authentication))===JSON.stringify(canary),true);
  await assert.rejects(reader.readExact({ ...ref,organisationId: "other" },binding.authentication),SecretFailure);
  assert.equal(await mongoInspection(scoped("recovery"),"isolation").inspect(ref),"present");
  await assert.rejects(scoped("recovery").collection("secret_material").findOne(ref),{ code: 13 });
  await assert.rejects(scoped("action").collection("secret_material").updateOne(ref,{ $set: { retired: true } }),{ code: 13 });
  // Linux bind mounts preserve file ownership and mode. Docker Desktop mediates the Windows filesystem.
  if (process.getuid?.() === 0) await chown(keyFile,actionUid,actionUid);
  stage = "trusted-container";
  await probe("action",passwords.get("action")!,ref);
  stage = "orchestration-container";
  await probe("orchestration",passwords.get("orchestration")!,ref);
  stage = "recovery-container";
  await probe("recovery",passwords.get("recovery")!,ref);
  stage = "cleanup";
  assert.equal(await mongoKeyMaintenance(scoped("rewrap"),"isolation",keys).dependencies("fixture-v1"),1);
  await mongoRetirement(scoped("cleanup"),"isolation").scheduleDeletion(ref);
  assert.equal(await admin.collection("secret_material").countDocuments({ ...ref,removed: true,wrapped: { $exists: false } }),1);
  console.log("Authenticated MongoDB: scoped write/read passed, foreign version absent, recovery view only, action mutation denied. Separate non-root containers: trusted mount readable, orchestration mount absent and collection read denied (13).");
} catch (error) {
  // Shell/driver errors can include inputs. Report only a whitelisted stage or numeric failure.
  console.error("Isolation failure",stage,error instanceof Error ? error.name : "unknown",error instanceof Error && "code" in error && typeof error.code === "number" ? error.code : "");
  process.exitCode = 1;
}
finally {
  await Promise.all(clients.map(c => c.close()));
  try { if (server) docker("rm","-f",namespace); }
  finally {
    if (network) docker("network","rm",namespace);
    await chmod(keyFile,0o600); await unlink(keyFile);
    await rmdir(directory);
  }
}
