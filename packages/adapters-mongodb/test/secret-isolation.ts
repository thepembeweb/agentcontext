import { execFileSync,spawn,spawnSync } from "node:child_process";
import { randomBytes,randomUUID } from "node:crypto";
import { mkdtemp,writeFile,chmod,chown,unlink,rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";
import { MongoClient } from "mongodb";
import { versionReference,SecretFailure } from "@agentcontext/credential-management";
import { configureVault,mongoAdministration,mongoInspection,mongoResolution,mongoRetirement,mongoKeyMaintenance,loadKeyring } from "../src/secret-provider";
import { MongoInfrastructure } from "../src/connection";
import { awsAcceptanceRoles, secretRoles } from "../src/secret-roles";
import { pilotMongoRole, verifyPilotMongoIsolation } from "../src/pilot-roles";
import { githubAcceptanceRoles,verifyGitHubAcceptanceDatabaseRoles } from "../src/github-acceptance-roles";
import { githubAcceptanceFenceRecords,githubIamFenceCollection } from "../src/github-iam-fence";
import { IamState } from "../src/iam-state";
import { runTransaction,type TransactionContext } from "../src/transaction";
import { applyMigrations, verifyFoundation } from "../src/migrations";

const image = "mongo:8.0.16", namespace = "ac-vault-"+randomUUID(),dbName = "synthetic";
const directory = await mkdtemp(join(tmpdir(),namespace)),password = randomBytes(32).toString("hex");
const keyFile = join(directory,"fixture-v1"),workloadFile = join(directory,"workload-fixture"),caFile = join(directory,"mongodb-ca.pem");
const clients: MongoClient[] = [];
const runtimes: MongoInfrastructure[] = [];
const actionUid = process.getuid?.() || 10001;
const orchestrationUid = actionUid === 10002 ? 10003 : 10002;
const docker = (...args: string[]) => execFileSync("docker",args,{ encoding: "utf8",env: { ...process.env,MONGO_INITDB_ROOT_PASSWORD: password },stdio: ["ignore","pipe","pipe"],windowsHide: true }).trim();
let network = false,server = false,stage = "bootstrap";
async function probe(role: "action" | "orchestration" | "recovery" | "api" | "publisher" | "execution",userPassword: string,ref: ReturnType<typeof versionReference>) {
  const action = role === "action";
  const args = ["run","--rm","-i","--network",namespace,"--cap-drop","ALL","--security-opt","no-new-privileges",
    "--user",action ? actionUid+":"+actionUid : orchestrationUid+":"+orchestrationUid,"--env","HOME=/tmp","--env","MONGOSH_DISABLE_TELEMETRY=1",
    ...(action ? ["--mount","type=bind,src="+keyFile+",dst=/run/vault/fixture-v1,readonly",
      "--mount","type=bind,src="+workloadFile+",dst=/run/aws/workload-fixture,readonly"] : []),
    "--entrypoint","mongosh",image,"--nodb","--quiet","--file","/dev/stdin"];
  const proc = spawn("docker",args,{ stdio: ["pipe","pipe","pipe"],windowsHide: true });
  let result = "";
  proc.stdout.on("data",chunk => { result += chunk; });
  proc.stderr.resume();
  const closed = new Promise<number|null>((resolve,reject) => { proc.once("error",reject); proc.once("close",resolve); });
  // Each process receives just its own SCRAM credentials. Never echo the script or connection string.
  const uri = "mongodb://"+role+":"+userPassword+"@"+namespace+":27017/"+dbName;
  proc.stdin.end(`const fs=require("fs"); const d=connect(${JSON.stringify(uri)});
    const key="/run/vault/fixture-v1"; const workload="/run/aws/workload-fixture"; const filter=${JSON.stringify(ref)};
    if (fs.existsSync("/var/run/docker.sock") || Object.keys(process.env).some(k=>/KEY_DIRECTORY|RECEIPT_KEY|MONGO_INITDB/.test(k))) quit(10);
    ${action ? 'if (fs.readFileSync(key).length!==32 || fs.readFileSync(workload).length!==32 || !d.secret_material.findOne(filter)) quit(11);' :
      `if(fs.existsSync(key) || fs.existsSync(workload)) quit(12);
      ${role === "publisher" ? "d.exec_records.findOne({}); d.exec_outbox.findOne({});" :
        `if(!${role === "recovery" ? "d.secret_material_metadata.findOne(filter)" : "d.workspace_modes.findOne({})"}) quit(13);`}
      try { d.secret_material.findOne(filter); quit(14); } catch(e) { if(e.code!==13) quit(15); }`}
    print("scope-check-passed");`);
  assert.equal(await closed,0,role+" workload probe");
  assert.equal(result.includes("scope-check-passed"),true);
}
try {
  await writeFile(keyFile,randomBytes(32),{ flag: "wx",mode: 0o400 });
  await writeFile(workloadFile,randomBytes(32),{ flag: "wx",mode: 0o400 });
  stage = "network";
  docker("network","create",namespace); network = true;
  stage = "server";
  docker("run","-d","--rm","--network",namespace,"--name",namespace,"-p","127.0.0.1::27017",
    "--tmpfs","/data/db","--tmpfs","/data/configdb",
    "-e","MONGO_INITDB_ROOT_USERNAME=fixture","-e","MONGO_INITDB_ROOT_PASSWORD","--entrypoint","bash",image,"-ec",
    "umask 077; openssl rand -base64 512 >/tmp/rs-key; " +
    "openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=synthetic-mongodb -addext subjectAltName=IP:127.0.0.1 " +
    "-keyout /tmp/tls-key.pem -out /tmp/tls-ca.pem 2>/dev/null; " +
    "cat /tmp/tls-key.pem /tmp/tls-ca.pem >/tmp/tls-server.pem; rm /tmp/tls-key.pem; " +
    "chown mongodb:mongodb /tmp/rs-key /tmp/tls-server.pem /tmp/tls-ca.pem; " +
    "exec docker-entrypoint.sh mongod --bind_ip_all --replSet isolation --keyFile /tmp/rs-key --tlsMode allowTLS " +
    "--tlsCertificateKeyFile /tmp/tls-server.pem --tlsCAFile /tmp/tls-ca.pem --tlsAllowConnectionsWithoutCertificates");
  server = true;
  const port = docker("port",namespace,"27017/tcp").match(/^127\.0\.0\.1:(\d+)$/u)?.[1];
  assert.ok(port);
  const connect = (user: string,pwd: string,authDb: string,tls?: { tls: true; tlsCAFile?: string }) => {
    const client = new MongoClient("mongodb://127.0.0.1:"+port,{ directConnection: true,auth: { username: user,password: pwd },authSource: authDb,
      serverSelectionTimeoutMS: 1000,...tls });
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
  stage = "replica-election";
  await admin.admin().command({ replSetInitiate: { _id: "isolation",members: [{ _id: 0,host: namespace+":27017" }] } });
  for (let i=0; !(await admin.command({ hello: 1 })).isWritablePrimary; i++) {
    if (i >= 60) throw Error("Replica election deadline");
    await wait(500);
  }
  stage = "schema";
  const adminUri = "mongodb://fixture:"+password+"@127.0.0.1:"+port+"/?directConnection=true&authSource=admin";
  const migration = await MongoInfrastructure.open({ uri: adminUri,database: dbName,environment: "test" });
  try { await applyMigrations(migration,{ now: () => new Date(0) }); } finally { await migration.close(); }
  await admin.collection("workspace_modes").insertOne({ synthetic: true });
  stage = "role-provisioning";
  const passwords = new Map<string,string>();
  for (const [role,privileges] of Object.entries(secretRoles(dbName))) {
    const pwd = randomBytes(32).toString("hex");
    if (role === "recovery") {
      // The storage role is supplemented with the ordinary shared lifecycle and IAM permissions.
      for (const collection of ["iam_sessions","iam_accounts","iam_credentials","iam_workspaces","iam_memberships","iam_grants",
        "connector_credentials","connector_activations"]) privileges.push({ resource: { db: dbName,collection },actions: ["find"] });
      for (const collection of ["iam_organisations","workspace_modes","connector_credential_operations"]) {
        privileges.push({ resource: { db: dbName,collection },actions: ["find","update"] });
      }
      privileges.push({ resource: { db: dbName,collection: "connector_credential_versions" },actions: ["find","insert"] },
        { resource: { db: dbName,collection: "audit_events" },actions: ["insert"] });
    }
    await admin.command({ createRole: role,privileges,roles: [] });
    await admin.command({ createUser: role,pwd,roles: [role] });
    passwords.set(role,pwd);
  }
  const scoped = (role: string) => connect(role,passwords.get(role)!,dbName);
  const scopedRuntime = async (role: string) => {
    const runtime = await MongoInfrastructure.open({ uri: "mongodb://"+role+":"+passwords.get(role)+"@127.0.0.1:"+port+
      "/?directConnection=true&authSource="+dbName,database: dbName,environment: "test" });
    runtimes.push(runtime);
    return runtime;
  };
  stage = "key-mount";
  const keys = await loadKeyring({ directory,active: "fixture-v1",retained: [] });
  const binding = { organisationId: "fixture",provider: "github",authentication: "github-installation",
    originId: "install",workspaceId: null,ownerId: null,connectorId: "connector" } as const;
  const ref = versionReference(binding,"operation","mongodb");
  const canary = { authentication: binding.authentication,privateKey: randomBytes(32).toString("hex") };
  stage = "scoped-write";
  const clock = { now: () => new Date(0) };
  await configureVault(await scopedRuntime("keyMaintenance"),"isolation",keys,clock,"initialize",keys.active);
  await mongoAdministration(await scopedRuntime("administration"),"isolation",keys,clock).store(ref,canary,true);
  for (const role of ["orchestration","administration","action","recovery","rewrap"]) {
    await assert.rejects(scoped(role).collection("secret_vault").updateOne({},{ $inc: { revision: 1 } }),{ code: 13 });
  }
  for (const role of ["orchestration","recovery"]) {
    await assert.rejects(scoped(role).collection("secret_vault").findOne({}),{ code: 13 });
  }
  stage = "scoped-read";
  const reader = mongoResolution(scoped("action"),"isolation",keys);
  assert.equal(JSON.stringify(await reader.readExact(ref,binding.authentication))===JSON.stringify(canary),true);
  await assert.rejects(reader.readExact({ ...ref,organisationId: "other" },binding.authentication),SecretFailure);
  assert.equal(await mongoInspection(scoped("recovery"),"isolation").inspect(ref),"present");
  await assert.rejects(scoped("recovery").collection("secret_material").findOne(ref),{ code: 13 });
  await assert.rejects(scoped("action").collection("secret_material").updateOne(ref,{ $set: { retired: true } }),{ code: 13 });
  // Linux bind mounts preserve file ownership and mode. Docker Desktop mediates the Windows filesystem.
  if (process.getuid?.() === 0) {
    await chown(keyFile,actionUid,actionUid);
    await chown(workloadFile,actionUid,actionUid);
  }
  stage = "trusted-container";
  await probe("action",passwords.get("action")!,ref);
  stage = "orchestration-container";
  await probe("orchestration",passwords.get("orchestration")!,ref);
  stage = "recovery-container";
  await probe("recovery",passwords.get("recovery")!,ref);
  stage = "pilot-roles";
  await writeFile(caFile,docker("exec",namespace,"cat","/tmp/tls-ca.pem")+"\n",{ flag: "wx",mode: 0o600 });
  const provision = async (profile: Parameters<typeof pilotMongoRole>[1], username: string) => {
    const policy = pilotMongoRole(dbName, profile);
    await admin.command({ createRole: policy.role, privileges: policy.privileges, roles: [] });
    const pwd = randomBytes(32).toString("hex");
    await admin.command({ createUser: username, pwd, roles: [policy.role] });
    return { username, policy, profile, pwd, db: connect(username,pwd,dbName) };
  };
  const verify = (identity: Awaited<ReturnType<typeof provision>>, db = identity.db) =>
    verifyPilotMongoIsolation(db, { ...identity.profile, expectedUsername: identity.username });
  const [api, publisher, execution] = await Promise.all([
    provision({ workload: "api" }, "api"),
    provision({ workload: "publisher" }, "publisher"),
    provision({ workload: "execution" }, "execution")
  ]);
  for (const [index, identity] of [api,publisher,execution].entries()) {
    stage = "ISO-R0" + (index + 1);
    await verify(identity);
    await verifyFoundation(identity.db);
    for (const collection of ["secret_material","secret_vault","secret_vault_fence","secret_material_metadata"]) {
      await assert.rejects(identity.db.collection(collection).findOne({}),{ code: 13 });
      await assert.rejects(identity.db.collection(collection).updateOne({},{ $set: { changed: true } }),{ code: 13 });
    }
    await assert.rejects(identity.db.collection("connector_credential_operations").insertOne({}),{ code: 13 });
    const role = identity.profile.workload;
    assert.ok(role !== "credential");
    await probe(role,identity.pwd,ref);
    stage = "ISO-R23";
    await verify(identity, connect(identity.username,identity.pwd,dbName,{ tls: true,tlsCAFile: caFile }));
    stage = "ISO-R24";
    await assert.rejects(connect(identity.username,identity.pwd,dbName,{ tls: true }).command({ ping: 1 }),{
      name: "MongoServerSelectionError"
    });
  }
  stage = "ISO-R04";
  const mongoPilot = await provision({ workload: "credential", provider: "mongodb" }, "credential-mongo-readiness");
  await verify(mongoPilot);
  assert.ok(await mongoPilot.db.collection("secret_material").findOne(ref));
  stage = "ISO-R21";
  await assert.rejects(mongoPilot.db.client.db("unrelated").collection("secret_material").findOne(ref),{ code: 13 });
  for (const [id, configured, presented] of [
    ["ISO-R06",execution,api], ["ISO-R07",api,execution], ["ISO-R08",execution,publisher], ["ISO-R09",api,mongoPilot]
  ] as const) {
    stage = id;
    await assert.rejects(verify(configured,presented.db), /Unexpected pilot MongoDB identity/u);
  }

  const grant = (collection: string, ...actions: string[]) => ({ resource: { db: dbName,collection },actions });
  const variant = async (id: string, identity: typeof api, privileges: typeof api.policy.privileges,
    roles: string[] = [], expected = /Unsafe pilot MongoDB privileges/u) => {
    stage = id;
    await admin.command({ updateRole: identity.policy.role, privileges, roles });
    try {
      await assert.rejects(verify(identity), error => {
        if (error instanceof Error && expected.test(error.message)) return true;
        if (error instanceof Error && /^(Unsafe|Unexpected|Incomplete).*pilot MongoDB/u.test(error.message)) {
          console.error(id, error.message);
        }
        return false;
      });
    }
    finally {
      await admin.command({ updateRole: identity.policy.role, privileges: identity.policy.privileges, roles: [] });
    }
  };
  await variant("ISO-R10",execution,[...execution.policy.privileges,grant("iam_credentials","update")]);
  // ISO-R11 is owner-deferred for update, which is required by change-password and reset-password.
  stage = "ISO-R11 approved API update";
  await api.db.collection("iam_credentials").updateOne({ userId: "absent-fixture-user" }, { $inc: { credentialVersion: 1 } });
  await variant("ISO-R11 excess API action",api,[...api.policy.privileges,grant("iam_credentials","remove")]);
  await variant("ISO-R12",publisher,[...publisher.policy.privileges,grant("iam_workspaces","find")]);
  await variant("ISO-R13",publisher,publisher.policy.privileges,["readWrite"]);
  await admin.command({ createRole: "custom-overprivileged", privileges: [grant("iam_credentials","update")], roles: [] });
  await variant("ISO-R14",execution,execution.policy.privileges,["custom-overprivileged"]);
  await admin.command({ createRole: "custom-redundant", privileges: [grant("exec_records","find")], roles: [] });
  await variant("Inherited role with redundant permissions",publisher,publisher.policy.privileges,
    ["custom-redundant"], /Unexpected pilot MongoDB role/u);
  await variant("ISO-R15",publisher,[...publisher.policy.privileges,grant("","find")]);

  const adminDb = admin.client.db("admin");
  for (const [id, privilege] of [
    ["ISO-R16", { resource: { db: "unrelated", collection: "exec_outbox" }, actions: ["find"] }],
    ["ISO-R17", { resource: { cluster: true }, actions: ["serverStatus"] }]
  ] as const) {
    stage = id;
    await adminDb.command({ createRole: id, privileges: [privilege], roles: [] });
    const roles = [{ role: id, db: "admin" }];
    await admin.command({ grantRolesToUser: publisher.username, roles });
    try { await assert.rejects(verify(publisher), /Unsafe.*pilot MongoDB/u); }
    finally { await admin.command({ revokeRolesFromUser: publisher.username, roles }); }
  }
  await variant("ISO-R18",publisher,[...publisher.policy.privileges,grant("exec_records","collStats")]);
  await variant("ISO-R19",publisher,publisher.policy.privileges.filter(p => p.resource.collection !== "exec_outbox"),
    [],/Incomplete pilot MongoDB privileges/u);
  await variant("ISO-R20",execution,[...execution.policy.privileges,grant("exec_records","remove")]);

  stage = "credential provider binding";
  await assert.rejects(verifyPilotMongoIsolation(mongoPilot.db, { workload: "credential", provider: "aws-secrets-manager",
    expectedUsername: mongoPilot.username }), /Unsafe pilot MongoDB privileges/u);
  await assert.rejects(verifyPilotMongoIsolation(scoped("keyMaintenance"), { workload: "credential", provider: "mongodb",
    expectedUsername: "keyMaintenance" }));
  await admin.command({ dropUser: mongoPilot.username });
  await admin.command({ dropRole: mongoPilot.policy.role });
  stage = "ISO-R05";
  const awsOnly = await provision({ workload: "credential", provider: "aws-secrets-manager" }, "credential-aws-readiness");
  await verify(awsOnly);
  stage = "ISO-R22";
  await assert.rejects(awsOnly.db.collection("secret_material").findOne({}),{ code: 13 });
  console.log("ISO-R01–R24 exercised with authenticated MongoDB and TLS. ISO-R11 verifies the approved API update exception and denies an extra action.");

  stage = "aws-acceptance-roles";
  const acceptanceDb = "ac_m68e_roles_fixture", adminAcceptance = admin.client.db(acceptanceDb);
  const acceptanceRoles = awsAcceptanceRoles(acceptanceDb);
  const roleConnections = new Map<string,ReturnType<MongoClient["db"]>>();
  for (const [role,privileges] of Object.entries(acceptanceRoles)) {
    const pwd = randomBytes(32).toString("hex");
    await adminAcceptance.command({ createRole: role,privileges,roles: [] });
    await adminAcceptance.command({ createUser: role,pwd,roles: [role] });
    roleConnections.set(role,connect(role,pwd,acceptanceDb).client.db(acceptanceDb));
  }
  const graph = roleConnections.get("aws-acceptance-ordinary")!, worker = roleConnections.get("aws-acceptance-protected")!;
  const canaryFilter = { canary: "synthetic-acceptance-roles" };
  for (const table of ["secret_material","secret_vault","secret_vault_fence","secret_material_metadata"]) {
    await adminAcceptance.collection(table).insertOne(canaryFilter);
    await assert.rejects(graph.collection(table).findOne(canaryFilter),{ code: 13 });
  }
  for (const table of ["secret_material","secret_vault","secret_vault_fence"]) {
    assert.ok(await worker.collection(table).findOne(canaryFilter));
    await assert.rejects(worker.collection(table).updateOne(canaryFilter,{ $set: { modified: true } }),{ code: 13 });
  }
  await graph.collection("exec_attempts").insertOne(canaryFilter);
  assert.equal((await worker.collection("exec_attempts").updateOne(canaryFilter,{ $set: { issueDigest: "synthetic" } })).matchedCount,1);
  const attempt = await graph.collection("exec_attempts").findOne(canaryFilter);
  assert.equal(attempt?.issueDigest,"synthetic");
  await graph.collection("exec_evidence").insertOne(canaryFilter);
  assert.ok(await worker.collection("exec_evidence").findOne(canaryFilter));
  await assert.rejects(graph.collection("exec_evidence").replaceOne(canaryFilter,{ changed: true }),{ code: 13 });
  await assert.rejects(graph.collection("exec_evidence").deleteOne(canaryFilter),{ code: 13 });
  await assert.rejects(worker.collection("exec_evidence").insertOne({ other: true }),{ code: 13 });
  await assert.rejects(graph.collection("exec_approvals").updateOne(canaryFilter,{ $set: { approved: true } }),{ code: 13 });
  await assert.rejects(graph.collection("connector_credentials").updateOne(canaryFilter,{ $set: { changed: true } }),{ code: 13 });
  await assert.rejects(worker.client.db("unrelated").collection("secret_material").findOne(canaryFilter),{ code: 13 });
  console.log("Authenticated AWS roles: ordinary material and evidence replacement denied, protected scoped issue and material read permitted.");

  stage = "github-acceptance-roles";
  const githubDb = "ac_m69e_roles_fixture", github = admin.client.db(githubDb);
  const githubRoles = githubAcceptanceRoles(githubDb);
  for (const [role,privileges] of Object.entries(githubRoles)) await github.command({ createRole: role,privileges,roles: [] });
  const githubUser = async (name: string,roles: string[]) => {
    const pwd = randomBytes(32).toString("hex");
    await github.command({ createUser: name,pwd,roles });
    return connect(name,pwd,githubDb).client.db(githubDb);
  };
  const ordinaryGitHub = await githubUser("ordinary",["github-acceptance-ordinary"]);
  const protectedGitHub = await githubUser("action",["github-acceptance-action","github-acceptance-vault-reader"]);
  const managedGitHub = await githubUser("management",["github-acceptance-management","github-acceptance-vault-admission"]);
  const issuer = await githubUser("authentication",["github-acceptance-authentication"]);
  await verifyGitHubAcceptanceDatabaseRoles(ordinaryGitHub,["github-acceptance-ordinary"]);
  await verifyGitHubAcceptanceDatabaseRoles(protectedGitHub,["github-acceptance-action","github-acceptance-vault-reader"]);
  await verifyGitHubAcceptanceDatabaseRoles(managedGitHub,["github-acceptance-management","github-acceptance-vault-admission"]);
  await verifyGitHubAcceptanceDatabaseRoles(issuer,["github-acceptance-authentication"]);
  await assert.rejects(verifyGitHubAcceptanceDatabaseRoles(issuer,["github-acceptance-ordinary"]));
  const authScope = { canary: "github-acceptance-role-check" };
  await github.collection("iam_organisations").insertOne(authScope);
  const org = ordinaryGitHub.collection("iam_organisations");
  assert.ok(await org.findOne(authScope));
  await assert.rejects(org.updateOne(authScope,{ $set: { "connectorPolicy.allowIndependentConnectors": true } }),{ code: 13 });
  await assert.rejects(org.replaceOne(authScope,{ modified: true }),{ code: 13 });
  await assert.rejects(org.deleteOne(authScope),{ code: 13 });
  assert.equal((await managedGitHub.collection("iam_organisations").updateOne(authScope,{ $set: { ownerWrite: true } })).modifiedCount,1);
  await github.collection("workspace_modes").insertOne(authScope);
  const modes = ordinaryGitHub.collection("workspace_modes");
  assert.ok(await modes.findOne(authScope));
  await assert.rejects(modes.updateOne(authScope,{ $set: { status: "active",mode: "independent",authorityRevision: 1 } }),{ code: 13 });
  await assert.rejects(modes.replaceOne(authScope,{ modified: true }),{ code: 13 });
  await assert.rejects(modes.deleteOne(authScope),{ code: 13 });
  assert.equal((await managedGitHub.collection("workspace_modes").updateOne(authScope,{ $set: { status: "archived" } })).modifiedCount,1);
  await assert.rejects(protectedGitHub.collection("workspace_modes").updateOne(authScope,{ $set: { status: "active" } }),{ code: 13 });
  const approvals = ordinaryGitHub.collection("exec_approvals");
  await assert.rejects(approvals.insertOne(authScope),{ code: 13 });
  await assert.rejects(approvals.replaceOne(authScope,{ modified: true }),{ code: 13 });
  await assert.rejects(approvals.deleteOne(authScope),{ code: 13 });
  const organisationId = "github-fence-org";
  const [lock] = githubAcceptanceFenceRecords(organisationId,[]);
  assert.ok(lock);
  await github.collection<typeof lock>(githubIamFenceCollection).insertOne(lock);
  const timestamp = "2026-01-15T00:00:00.000Z";
  await github.collection("iam_organisations").insertOne({
    id:organisationId,singleton:"organisation",schemaVersion:1,revision:1,fence:1,
    slug:"github-fence-org",name:"GitHub fence fixture",status:"active",createdAt:timestamp,updatedAt:timestamp,
    connectorPolicy:{ allowIndependentConnectors:true },publicationPolicy:{ requireIndependentReview:false }
  });
  const transaction = <T>(db: typeof github,body: (tx: TransactionContext) => Promise<T>) =>
    runTransaction(db.client,db,{ transactionMS:5000,operationMS:2000,retries:3 },"github-iam-fence-fixture",body,"snapshot",() => {});
  await transaction(ordinaryGitHub,tx => new IamState(tx,organisationId).fence(1));
  let admit!: () => void, change!: () => void;
  const admitted = new Promise<void>(resolve => { admit = resolve; });
  const changed = new Promise<void>(resolve => { change = resolve; });
  const stale = assert.rejects(transaction(protectedGitHub,async tx => {
    const state = new IamState(tx,organisationId);
    await state.revision();
    admit();
    await changed;
    await state.fence(1);
    assert.fail("A stale protected admission must never commit");
  }),{ code: "conflict" });
  try {
    await Promise.race([admitted,stale.then(() => assert.fail("Protected admission did not start"))]);
    await transaction(managedGitHub,tx => new IamState(tx,organisationId).fence(1,true));
  } finally { change(); }
  await stale;
  await transaction(protectedGitHub,tx => new IamState(tx,organisationId).fence(2));
  await github.collection("secret_material").insertOne(authScope);
  await assert.rejects(ordinaryGitHub.collection("secret_material").findOne(authScope),{ code: 13 });
  assert.ok(await protectedGitHub.collection("secret_material").findOne(authScope));
  await assert.rejects(protectedGitHub.collection("secret_material").updateOne(authScope,{ $set: { changed: true } }),{ code: 13 });
  await assert.rejects(ordinaryGitHub.collection("github_connector_setups").insertOne(authScope),{ code: 13 });
  await managedGitHub.collection("github_connector_setups").insertOne(authScope);
  assert.ok(await ordinaryGitHub.collection("github_connector_setups").findOne(authScope));
  await protectedGitHub.collection("exec_evidence").insertOne(authScope);
  assert.ok(await ordinaryGitHub.collection("exec_evidence").findOne(authScope));
  await assert.rejects(ordinaryGitHub.collection("exec_evidence").insertOne({ ...authScope }),{ code: 13 });
  await assert.rejects(ordinaryGitHub.collection("exec_evidence").replaceOne(authScope,{ modified: true }),{ code: 13 });
  await assert.rejects(ordinaryGitHub.collection("exec_evidence").deleteOne(authScope),{ code: 13 });
  await assert.rejects(protectedGitHub.collection("exec_evidence").deleteOne(authScope),{ code: 13 });
  await ordinaryGitHub.collection("knowledge_snapshots").insertOne({ ...authScope });
  await assert.rejects(ordinaryGitHub.collection("knowledge_snapshots").replaceOne(authScope,{ modified: true }),{ code: 13 });
  await assert.rejects(ordinaryGitHub.collection("knowledge_snapshots").deleteOne(authScope),{ code: 13 });
  await issuer.collection("iam_sessions").insertOne({ ...authScope });
  assert.ok(await ordinaryGitHub.collection("iam_sessions").findOne(authScope));
  await assert.rejects(ordinaryGitHub.collection("iam_sessions").insertOne({ ...authScope }),{ code: 13 });
  await assert.rejects(ordinaryGitHub.collection("iam_sessions").updateOne(authScope,{ $set: { changed: true } }),{ code: 13 });
  await assert.rejects(issuer.collection("secret_material").findOne(authScope),{ code: 13 });
  await assert.rejects(issuer.collection("exec_evidence").insertOne({ ...authScope }),{ code: 13 });
  await assert.rejects(protectedGitHub.client.db("unrelated").collection("exec_evidence").findOne(authScope),{ code: 13 });
  assert.equal(Object.keys(githubAcceptanceRoles(githubDb,"aws-secrets-manager")).some(role => role.includes("-vault-")),false);
  console.log("Authenticated GitHub roles: ordinary protected evidence writes and vault access denied, snapshots append-only, scoped GitHub action and setup writes permitted.");

  stage = "aws-history-disclosure";
  const historyDb = "ac_m68e_history_"+randomUUID().replaceAll("-","");
  const history = admin.client.db(historyDb), historyCredentials = new Map<string,string>();
  for (const [role,privileges] of Object.entries(awsAcceptanceRoles(historyDb))) {
    const pwd = randomBytes(32).toString("hex");
    await history.command({ createRole: role,privileges,roles: [] });
    await history.command({ createUser: role,pwd,roles: [role] });
    historyCredentials.set(role,pwd);
  }
  const runner = fileURLToPath(new URL("../../../apps/credential-worker/test/run-mongo-provider.mjs",import.meta.url));
  const cwd = fileURLToPath(new URL("../../../apps/credential-worker/",import.meta.url));
  const result = spawnSync(process.execPath,[runner,"test/aws-credentials.integration.ts","-t","M6.8e R02 history"],{
    cwd,encoding: "utf8",timeout: 180_000,windowsHide: true,stdio: ["ignore","pipe","pipe"],
    env: { ...process.env,AGENTCONTEXT_MONGO_TEST:"local-replica",AGENTCONTEXT_TEST_STACK:"m611a",
      AGENTCONTEXT_AWS_HISTORY_REPLICA: JSON.stringify({ port:Number(port),database:historyDb,admin:password,
        ordinary:historyCredentials.get("aws-acceptance-ordinary"),protectedWorker:historyCredentials.get("aws-acceptance-protected") }) }
  });
  if (result.status !== 0) {
    let diagnostic = (result.stdout ?? "")+"\n"+(result.stderr ?? "");
    for (const value of [password,...historyCredentials.values()]) diagnostic = diagnostic.replaceAll(value,"[redacted]");
    const lines = diagnostic.split(/\r?\n/u);
    console.error(lines.filter(line => line.startsWith("AWS history role denial")).join("\n"));
    console.error(lines.slice(-32).join("\n"));
    throw Error("Authenticated AWS history case failed");
  }
  const output = result.stdout;
  assert.match(output,/R02 history.*"authenticated":true/u);
  console.log(output.split(/\r?\n/u).find(line => line.startsWith("R02 history ")));
  console.log("Authenticated AWS history: ordinary-role partial report staging and invocation reclassification exercised against signed evidence.");
  stage = "cleanup";
  assert.equal(await mongoKeyMaintenance(await scopedRuntime("rewrap"),"isolation",keys).dependencies("fixture-v1"),1);
  await mongoRetirement(scoped("cleanup"),"isolation").scheduleDeletion(ref);
  assert.equal(await admin.collection("secret_material").countDocuments({ ...ref,removed: true,wrapped: { $exists: false } }),1);
  stage = "scoped-reconciliation";
  const child = fileURLToPath(new URL("../../../apps/credential-worker/test/scoped-recovery-child.ts",import.meta.url));
  const runChild = (action: string,uri: string) => {
    const env = { ...process.env,MONGODB_URI: uri };
    delete (env as NodeJS.ProcessEnv).SECRET_KEY_DIRECTORY;
    delete (env as NodeJS.ProcessEnv).CREDENTIAL_RECEIPT_KEY;
    if (action === "seed") (env as NodeJS.ProcessEnv).SECRET_KEY_DIRECTORY = directory;
    assert.equal(execFileSync(process.execPath,["--import","tsx",child,action],{ encoding: "utf8",env,windowsHide: true,
      stdio: ["ignore","pipe","pipe"] }).trim(),"scope-pass");
  };
  runChild("seed",adminUri);
  runChild("recover","mongodb://recovery:"+passwords.get("recovery")+"@127.0.0.1:"+port+"/?directConnection=true&authSource="+dbName);
  console.log("Authenticated replica set: scoped write/read, keyless IAM-authorised reconciliation, action mutation denial and maintenance-only configuration changes passed. Separate non-root containers: trusted vault and workload mounts readable, orchestration mounts absent and collection read denied (13).");
} catch (error) {
  // Shell/driver errors can include inputs. Report only a whitelisted stage or numeric failure.
  console.error("Isolation failure",stage,error instanceof Error ? error.name : "unknown",error instanceof Error && "code" in error && typeof error.code === "number" ? error.code : "");
  process.exitCode = 1;
}
finally {
  await Promise.all(runtimes.map(r => r.close()));
  await Promise.all(clients.map(c => c.close()));
  try { if (server) docker("rm","-f",namespace); }
  finally {
    if (network) docker("network","rm",namespace);
    await chmod(keyFile,0o600); await unlink(keyFile);
    await chmod(workloadFile,0o600); await unlink(workloadFile);
    await unlink(caFile).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    await rmdir(directory);
  }
}
