import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash,generateKeyPairSync,randomBytes,randomUUID,sign,X509Certificate,type KeyObject } from "node:crypto";
import { mkdtemp,mkdir,realpath,rm,writeFile } from "node:fs/promises";
import { request } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename,dirname,resolve,join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { canonicalJson,type ModelJson } from "../packages/domain/src/model-gateway";
import { apiContract } from "../packages/contracts/src/index";
import { readSessionCookie } from "../packages/transport/src/cookies";
import { githubAcceptanceRoleDigest } from "../packages/adapters-mongodb/src/github-acceptance-roles";
import { githubSocketStartupLock,observeGitHubHost } from "./github-acceptance-host.mjs";
import { gitHubCandidate } from "./github-acceptance-images.mjs";
import { githubActivationEvidence } from "../apps/credential-worker/src/github/acceptance-activation";
import { describeGitHubDeployment,githubDeploymentConfigurationHash as digest } from "../apps/credential-worker/src/github/acceptance-deployment";
import { githubDeploymentScopeDigest,offlineGitHubPlan,type GitHubDeploymentPlan } from "../apps/credential-worker/src/github/acceptance-plan";

const root = resolve(import.meta.dirname,".."), candidate = gitHubCandidate();
const temporary = await mkdtemp(join(tmpdir(),"m69e-deployment-"));
const project = "m69e-fixture-"+randomUUID().slice(0,8);
const volumeNames = ["common","edge","ordinary","worker","provision","vault","socket","ledger","channel","mongo"] as const;
const volume = (name: typeof volumeNames[number]) => project+"-"+name;
const stage = { name:"inputs" };
const docker = (...args: string[]) => execFileSync("docker",args,{ cwd:root,encoding:"utf8",stdio:["ignore","pipe","pipe"],windowsHide:true,timeout:120_000 }).trim();
const localImage = "mongo:8.0.16";
const images = Object.fromEntries(["edge","ordinary","protected"].map(task => [task,"agentcontext-github-"+task+":"+candidate]));
const hostPort = async () => {
  const server = createServer();
  await new Promise<void>(done => server.listen(0,"127.0.0.1",done));
  const address = server.address();
  await new Promise<void>(done => server.close(() => done()));
  if (!address || typeof address === "string") throw new Error("Fixture loopback unavailable");
  return address.port;
};
const origin = "https://localhost:"+await hostPort();
const egress = project+"-egress", authority = project+"-authority", box = project+"-files", mongo = project+"-mongo";
const fixtureConfig = join(temporary,"compose.fixture.json");
const compose = (...args: string[]) => docker("compose","-p",project,"-f",fixtureConfig,...args);
function probe(operation: "prestart-isolation" | "active-isolation") {
  try { return JSON.parse(compose("run","-T","--rm","--no-deps","--entrypoint","node","ordinary","--import","tsx/esm","apps/api/src/github-acceptance-ordinary.ts",operation)); }
  catch (error) {
    if (error instanceof Error && "stderr" in error) {
      const messages = (String(error.stderr)+"\n"+("stdout" in error ? String(error.stdout) : "")).split("\n").filter(line =>
        /(?:cannot find|not found|denied|unavailable|failed to create|error code|uncaught exception)/iu.test(line));
      if (messages.length) console.error(messages.slice(-3).join("\n"));
    }
    throw error;
  }
}
const sha = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const pub = (key: KeyObject) => key.export({ type:"spki",format:"pem" });
const keyHash = (key: KeyObject) => sha(key.export({ type:"spki",format:"der" }));
const certHash = (key: string) => sha(new X509Certificate(key).raw);
const put = async (target: string,value: string | Uint8Array | object) => {
  const file = join(temporary,"upload");
  await writeFile(file, typeof value === "string" || value instanceof Uint8Array ? value : JSON.stringify(value));
  const destination = "/fixture/"+target, staging = destination+".incoming";
  docker("cp",file,box+":"+staging);
  const owner = target.startsWith("vault/");
  docker("exec",box,"sh","-ec",'chmod "$1" "$3"; if [ "$2" = vault ]; then chown 10002:10001 "$3"; fi; mv -f -- "$3" "$4"',
    "fixture-put",owner ? "0440" : "0444",owner ? "vault" : "unchanged",staging,destination);
};
const get = (name:string) => docker("exec",box,"cat","/fixture/"+name);
const env = async (key: string,value: string) => { process.env["GITHUB_ACCEPTANCE_"+key] = value; };
const nextId = () => randomBytes(32).toString("hex");
const accounts = { ordinary:nextId(),authentication:nextId(),management:nextId(),action:nextId() };
const admin = nextId(), database = "ac_m69e_"+project.replaceAll("-","_"), password = "Synthetic-fixture-"+nextId(), marker = "ac-github-acceptance-canary-"+nextId();
function fixtureDatabase(role: "admin" | "ordinary",program: string): unknown {
  const credentials = role === "ordinary" ? "ordinary:"+accounts.ordinary : "fixture:"+admin;
  const auth = role === "ordinary" ? database : "admin";
  const uri = "mongodb://"+credentials+"@127.0.0.1:27017/"+auth+
    "?directConnection=true&tls=true&tlsCAFile=/run/fixture-mongo/server.crt";
  const output = execFileSync("docker",["exec","-i",mongo,"mongosh","--nodb","--quiet","--file","/dev/stdin"],{
    cwd:root,encoding:"utf8",stdio:["pipe","pipe","pipe"],windowsHide:true,timeout:30_000,
    input:`const scoped = connect(${JSON.stringify(uri)}).getSiblingDB(${JSON.stringify(database)});
      print(JSON.stringify((() => { ${program} })()));`
  });
  return JSON.parse(output);
}
const operator = generateKeyPairSync("ed25519"), reviewer = generateKeyPairSync("ed25519");
const source = generateKeyPairSync("ed25519"), evidence = generateKeyPairSync("ed25519");
const app = generateKeyPairSync("rsa",{ modulusLength:2048 }), signingKeySha256 = keyHash(app.publicKey);
const fixed = { organisationId:"fixture-organisation",agentWorkspaceId:"fixture-agents",knowledgeWorkspaceId:"fixture-knowledge" };
const now = new Date(), expires = new Date(now.getTime()+90*60_000).toISOString();
const plan: GitHubDeploymentPlan = { version:2,candidate,baseline:"10c7fb0ad0e123c5a06302c11bf86eb15741ac0d",
  campaign:project,deployment:project,provider:"mongodb",scope:{ ...fixed,accountId:40,appId:20,installationId:30,
    patUserId:50,repositoryIds:[60],excludedRepositoryId:61,appKeyFingerprint:signingKeySha256,executionStrategy:"scripted-repository-investigator" },
  maxRequests:510,deadline:expires,deploymentManifestDigest:"0".repeat(64),
  allocations:[{ phase:"protected-bootstrap",runId:"bootstrap",maxRequests:0 },{ phase:"selected-provider",runId:"provider",maxRequests:0 },
    { phase:"independent-pat",runId:"pat",maxRequests:125 },{ phase:"agent-execution",runId:"agent",maxRequests:125 },
    { phase:"knowledge-ingestion",runId:"knowledge",maxRequests:245 },{ phase:"upstream-observation",runId:"observation",maxRequests:5 },
    { phase:"recovery-bootstrap",runId:"recovery-bootstrap",maxRequests:0 },{ phase:"recovery-provider",runId:"recovery-provider",maxRequests:0 },
    { phase:"restart-recovery",runId:"restart-recovery",maxRequests:10 }]
};
function approve(phase: GitHubDeploymentPlan["allocations"][number]["phase"]) {
  const allocation = plan.allocations.find(item => item.phase === phase)!;
  const category = phase === "protected-bootstrap" || phase === "recovery-bootstrap" ? "bootstrap" :
    phase === "selected-provider" || phase === "recovery-provider" ? "provider-verification" :
    phase === "upstream-observation" ? "upstream-observation" : "live-execution";
  const approval = { approvalId:phase,digest:offlineGitHubPlan(plan).digest,phase,runId:allocation.runId,deadline:expires,category };
  return { ...approval,signature:sign(null,Buffer.from(JSON.stringify(["agentcontext-github-acceptance-v2",...Object.values(approval)])),operator.privateKey).toString("base64url") };
}
async function eventually<T>(check: () => T | Promise<T>,description: string) {
  for (let i=0;i<75;i++) {
    try { return await check(); } catch { await wait(400); }
  }
  throw new Error(description);
}
const volumesCreated: string[] = [], networksCreated:string[] = [];
let composeReady = false;
try {
  stage.name = "isolated volumes";
  for (const name of volumeNames) { docker("volume","create",volume(name)); volumesCreated.push(volume(name)); }
  for (const network of [authority,egress]) {
    docker("network","create","--internal",network);
    networksCreated.push(network);
  }
  docker("run","--detach","--name",box,"--network","none","--pull","never",
    ...volumeNames.flatMap(name => ["-v",volume(name)+":/fixture/"+name]),
    "--entrypoint","sleep",localImage,"infinity");
  const certs = [["edge/public","localhost","DNS:localhost,IP:127.0.0.1","serverAuth"],["edge/upstream","fixture-edge","DNS:fixture-edge","clientAuth"],
    ["ordinary/listener","ordinary","DNS:ordinary","serverAuth"],["worker/listener","protected","DNS:protected","serverAuth"],
    ["mongo/server","mongo","DNS:mongo,DNS:localhost,IP:127.0.0.1","serverAuth"]];
  for (const [file,cn,san,usage] of certs) docker("exec",box,"openssl","req","-x509","-newkey","rsa:2048","-nodes","-days","1",
    "-subj","/CN="+cn,"-addext","subjectAltName="+san,"-addext","extendedKeyUsage="+usage,
    "-keyout","/fixture/"+file+".key","-out","/fixture/"+file+".crt");
  docker("exec",box,"sh","-ec","cat /fixture/mongo/server.key /fixture/mongo/server.crt > /fixture/mongo/server.pem; "+
    "openssl rand -base64 512 > /fixture/mongo/replica.key; "+
    "chown 999:999 /fixture/mongo/server.pem /fixture/mongo/replica.key; chmod 0400 /fixture/mongo/server.pem /fixture/mongo/replica.key; "+
    "chmod 0444 /fixture/edge/*.key /fixture/ordinary/*.key /fixture/worker/*.key; "+
    "chown 10002:10001 /fixture/socket /fixture/ledger; chmod 0770 /fixture/socket; chmod 0700 /fixture/ledger");
  for (const target of ["ordinary","worker"] as const) await put(target+"/edge-client-ca.crt",get("edge/upstream.crt"));
  await put("edge/ordinary-ca.crt",get("ordinary/listener.crt"));
  await put("edge/protected-ca.crt",get("worker/listener.crt"));
  const ca = get("mongo/server.crt");
  await put("common/mongo-ca.crt",ca);
  const caFile = join(temporary,"mongo-ca.crt");
  await writeFile(caFile,ca);
  stage.name = "authenticated TLS replica set";
  docker("run","-d","--name",mongo,"--pull","never","--network",authority,"--network-alias","mongo",
    "-v",volume("mongo")+":/run/fixture-mongo:ro","--tmpfs","/data/db:uid=999,gid=999,mode=0700","--tmpfs","/data/configdb:uid=999,gid=999,mode=0700",
    "--entrypoint","bash",localImage,"-ec","exec gosu mongodb mongod --bind_ip_all --replSet github-fixture "+
    "--keyFile /run/fixture-mongo/replica.key --tlsMode requireTLS --tlsCertificateKeyFile /run/fixture-mongo/server.pem "+
    "--tlsCAFile /run/fixture-mongo/server.crt --tlsAllowConnectionsWithoutCertificates");
  const shell = (...args:string[]) => docker("exec",mongo,"mongosh","--tls","--tlsCAFile","/run/fixture-mongo/server.crt",
    "--host","127.0.0.1","--quiet",...args);
  await eventually(() => shell("--eval","db.adminCommand({ping:1}).ok"),"TLS replica unavailable");
  shell("--eval",'rs.initiate({_id:"github-fixture",members:[{_id:0,host:"mongo:27017"}]})');
  await eventually(() => assert.equal(shell("--eval","db.hello().isWritablePrimary"),"true"),"TLS replica election unavailable");
  shell("--eval",'db.getSiblingDB("admin").createUser({user:"fixture",pwd:'+JSON.stringify(admin)+',roles:["root"]})');
  const dbUri = (u:string,p:string,auth:string) => "mongodb://"+u+":"+p+"@mongo:27017/"+auth+
    "?directConnection=true&tls=true&tlsCAFile=/run/github-scope/mongo-ca.crt";
  assert.equal(fixtureDatabase("admin","return scoped.runCommand({ ping: 1 }).ok;"),1);

  stage.name = "deployment bindings";
  const channelToken = nextId(), route = {
    ordinaryServerName:"ordinary",protectedServerName:"protected",ordinaryCertificateDigest:certHash(get("ordinary/listener.crt")),
    protectedCertificateDigest:certHash(get("worker/listener.crt")),clientCertificateDigest:certHash(get("edge/upstream.crt"))
  };
  const provider = { database,canary:sha(marker),type:"mongodb",deployment:"fixture" };
  const enrollment = { managed:{ organisationId:fixed.organisationId,configurationId:"fixture-app",
    connection:{ authentication:"github-installation",appId:20,clientId:"fixture",installationId:30,accountId:40 },
    workspaceId:null,ownerId:null,signingKeySha256 },slug:"fixture",independent:[fixed.agentWorkspaceId,fixed.knowledgeWorkspaceId].map(workspaceId =>
    ({ organisationId:fixed.organisationId,configurationId:workspaceId,connection:{ authentication:"github-fine-grained-token",userId:50,accountId:40 },
      workspaceId,ownerId:"fixture-owner",signingKeySha256:null })) };
  const pat = "github_pat_"+nextId()+nextId();
  for (const [target,value] of Object.entries({
    "common/operator.pub":pub(operator.publicKey),
    "common/isolation.pub":pub(reviewer.publicKey),"common/source.pub":pub(source.publicKey),"channel/token":channelToken,"edge/routes.json":route,
    "ordinary/ordinary.mongo":dbUri("ordinary",accounts.ordinary,database),"worker/action.mongo":dbUri("action",accounts.action,database),
    "worker/management.mongo":dbUri("management",accounts.management,database),"worker/authentication.mongo":dbUri("authentication",accounts.authentication,database),
    "worker/provider.json":provider,"worker/enrollment.json":enrollment,
    "worker/receipt.key":nextId(),"worker/fixture.pat":pat,
    "worker/source.key":source.privateKey.export({ type:"pkcs8",format:"pem" }),
    "worker/evidence.key":evidence.privateKey.export({ type:"pkcs8",format:"pem" }),
    "worker/app.key":app.privateKey.export({ type:"pkcs8",format:"pem" }),"vault/fixture-v1":randomBytes(32),
    "provision/seed.json":{ adminUri:dbUri("fixture",admin,"admin"),database,password,marker,users:accounts }
  })) await put(target,value);
  const script = resolve(root,"apps/api/test/github-deployment-image-fixture.ts");
  const readFixture = resolve(root,"apps/credential-worker/test/github-read-fixture.ts");
  const scriptTarget = "/opt/agentcontext/apps/api/test/github-deployment-image-fixture.ts";
  const sourceTarget = "/opt/agentcontext/apps/credential-worker/test/github-read-fixture.ts";
  const fixtureMount = (host:string,target:string) => ({ type:"bind",source:host,target,read_only:true });
  const directories = Object.fromEntries([["SCOPE","common"],["SOCKET","socket"],["LEDGER","ledger"],
    ["WORKER","worker"],["ORDINARY","ordinary"],["EDGE","edge"],["CHANNEL","channel"]].map(([key,path]) => [key+"_DIR",join(temporary,path!)]));
  for (const location of Object.values(directories)) await mkdir(location);
  for (const [key,value] of Object.entries({ ...directories,CANDIDATE_SHA:candidate,DATABASE:database,
    LISTEN:"127.0.0.1:"+new URL(origin).port,MONGO_NETWORK:authority,PROVIDER_NETWORK:egress,PROTECTED_ENV:caFile }))
    await env(key,value);
  const protectedEnv = join(temporary,"protected.env");
  await writeFile(protectedEnv,"SECRET_MANAGEMENT_PROVIDER=mongodb\nSECRET_DEPLOYMENT_ID=fixture\nSECRET_ACTIVE_KEY_ID=fixture-v1\nSECRET_KEY_DIRECTORY=/run/vault\n");
  await env("PROTECTED_ENV",protectedEnv);
  const config = JSON.parse(docker("compose","-p",project,"-f","compose.github-acceptance.yml","config","--format","json"));
  config.volumes = {};
  const targets = new Map([["/run/github-scope","common"],["/run/github-edge","edge"],["/run/github-ordinary","ordinary"],["/run/github-worker","worker"],
    ["/run/github-acceptance","socket"],["/var/lib/github-acceptance","ledger"],["/run/github-channel","channel"]]);
  function named(name:typeof volumeNames[number],target:string,read_only:boolean) {
    config.volumes[name] = { external:true,name:volume(name) };
    return { type:"volume",source:name,target,read_only };
  }
  for (const [service,spec] of Object.entries(config.services) as [string,{ build?:unknown; image:string; volumes:{target:string;read_only:boolean}[];entrypoint?:string[] }][]) {
    delete spec.build;
    spec.image = images[service]!;
    spec.volumes = spec.volumes.map(item => named(targets.get(item.target) as typeof volumeNames[number],item.target,item.read_only));
    if (service !== "edge") {
      const entry = service === "ordinary" ? "ordinary" : "protected";
      spec.entrypoint = [...spec.entrypoint!.slice(0,4),...(service === "protected" ? githubSocketStartupLock : []),
        "node","--import","tsx/esm",scriptTarget,entry];
      spec.volumes.push(fixtureMount(script,scriptTarget),fixtureMount(readFixture,sourceTarget));
      if (service === "protected") spec.volumes.push(named("vault","/run/vault",true));
    }
  }
  await writeFile(fixtureConfig,JSON.stringify(config));
  composeReady = true;
  stage.name = "observed fixture host";
  compose("up","-d","--no-build","--pull","never");
  const containerId = (name:string) => docker("inspect","--format","{{.Id}}",name);
  const ids = { edge:containerId(compose("ps","-q","edge")),ordinary:containerId(compose("ps","-q","ordinary")),
    protectedWorker:containerId(compose("ps","-q","protected")),mongo:containerId(mongo) };
  const hostPolicy = { authority,provider:egress,destinations:[] };
  const inspectHost = () => observeGitHubHost(ids,hostPolicy,"isolated-fixture",(_command,...args)=>docker(...args));
  docker("network","connect",egress,ids.ordinary);
  try { assert.throws(inspectHost); }
  finally { docker("network","disconnect",egress,ids.ordinary); }
  const provisionedHost = inspectHost();
  assert.equal(provisionedHost.candidate,candidate);
  const { ordinary,protectedWorker,edge,networkPolicyDigest } = provisionedHost;
  const deployment = describeGitHubDeployment({ version:1,deployment:project,candidate,baseline:plan.baseline,
    scopeDigest:githubDeploymentScopeDigest(plan),provider:"mongodb",providerConfigurationDigest:digest(provider),
    ordinary:{ image:ordinary.image,uid:ordinary.uid,mounts:ordinary.mounts,mongoRole:githubAcceptanceRoleDigest(database,["github-acceptance-ordinary"]) },
    protectedWorker:{ image:protectedWorker.image,uid:protectedWorker.uid,mounts:protectedWorker.mounts,mongoRole:digest([
      githubAcceptanceRoleDigest(database,["github-acceptance-management","github-acceptance-vault-admission"]),
      githubAcceptanceRoleDigest(database,["github-acceptance-action","github-acceptance-vault-reader"]),
      githubAcceptanceRoleDigest(database,["github-acceptance-authentication"])]) },
    edge:{ image:edge.image,uid:edge.uid,mounts:edge.mounts,origin,
      tlsCertificateDigest:certHash(get("edge/public.crt")),routeConfigurationDigest:digest(route) },
    networkPolicyDigest,channel:{ socket:"/run/github-acceptance/worker.sock",authenticationDigest:sha(channelToken) },
    appConfigurationDigest:digest(enrollment),appKeyFingerprint:signingKeySha256,sourceKey:keyHash(source.publicKey),
    evidenceKey:keyHash(evidence.publicKey),operatorKey:keyHash(operator.publicKey),isolationKey:keyHash(reviewer.publicKey) });
  plan.deploymentManifestDigest = deployment.digest;
  await put("common/plan.json",plan);
  await put("common/manifest.json",deployment.manifest);
  await put("worker/bootstrap-approval.json",approve("protected-bootstrap"));
  stage.name = "fixture provisioning";
  docker("run","--rm","--pull","never","--network",authority,
    "-v",volume("common")+":/run/github-scope:ro","-v",volume("provision")+":/run/provision:ro","-v",volume("vault")+":/run/vault:ro",
    "-v",script+":"+scriptTarget+":ro","-v",readFixture+":"+sourceTarget+":ro",
    "--entrypoint","node",images.protected!,"--import","tsx/esm",scriptTarget,"seed");
  stage.name = "ordinary pre-start isolation";
  const prestart = probe("prestart-isolation");
  assert.equal(prestart.mountsAbsent,true);
  assert.equal(prestart.mongoSecretsDenied,true);
  await put("common/prestart.json",prestart);
  stage.name = "protected and ordinary startup with mutual TLS";
  await put("common/start","fixture");
  const edgePublicCertificate = get("edge/public.crt");
  type Reply = { status:number;data:unknown;cookies:string[] };
  function browser(path:string,body?:object,headers:Record<string,string> = {}): Promise<Reply> {
    return new Promise((resolve,reject) => {
      const payload = body && JSON.stringify(body), call = request(new URL(path,origin),{ family:4,ca:edgePublicCertificate,
        method:payload ? "POST" : "GET",signal:AbortSignal.timeout(65_000),
        headers:{ origin,...(payload && { "content-type":"application/json","content-length":String(Buffer.byteLength(payload)) }),...headers } },reply => {
        let data = "";
        reply.on("data",chunk => { data += String(chunk); });
        reply.on("end",() => { try { resolve({ status:reply.statusCode!,data:JSON.parse(data),cookies:reply.headers["set-cookie"] ?? [] }); }
          catch { reject(new Error("Fixture API returned invalid JSON")); } });
        reply.once("error",reject);
      });
      call.once("error",reject);
      call.end(payload);
    });
  }
  const login = await eventually(async () => {
    const response = await browser("/api/v1/auth/login",{ email:"owner@example.test",password });
    assert.equal(response.status,200); return response;
  },"Authentication issuer unavailable over mutual TLS");
  const cookie = login.cookies.map(value => value.split(";",1)[0]).join("; ");
  const headers = { cookie,"x-csrf-token":apiContract.login.responses[200].parse(login.data).data.csrfToken };
  const sessionToken = readSessionCookie(cookie);
  assert.ok(sessionToken && headers["x-csrf-token"]);
  const credentials = JSON.stringify({ sessionToken,csrfToken:headers["x-csrf-token"] });
  const probeAuthenticated = () => JSON.parse(execFileSync("docker",[
    "compose","-p",project,"-f",fixtureConfig,"exec","-T","ordinary",
    "node","--import","tsx/esm","apps/api/src/github-acceptance-ordinary.ts","authenticated-isolation"
  ],{ cwd:root,input:credentials,encoding:"utf8",stdio:["pipe","pipe","pipe"],windowsHide:true,timeout:45000 }));
  const log = (event:string,service = "protected") => {
    const line = compose("logs","--no-log-prefix",service).split("\n").reverse().find(line => line.includes('"event":"'+event+'"'));
    if (!line) throw new Error("Protected fixture has not emitted its current stage");
    return JSON.parse(line);
  };
  let boot = await eventually(() => log("github-protected-bootstrap"),"Protected bootstrap unavailable");
  let active = probe("active-isolation");
  assert.ok(Object.values(active.active).every(value => value === "denied"));
  assert.equal(active.bootNonce,boot.bootstrap.nonce);
  stage.name = "boot-bound authenticated isolation";
  let authenticated = probeAuthenticated();
  assert.equal(authenticated.bootNonce,boot.bootstrap.nonce);
  assert.equal(Object.keys(authenticated.authenticated).length,4);
  assert.ok(!compose("logs","protected").includes("fixture-transport"));
  stage.name = "selected provider and signed activation";
  await put("worker/provider-approval.json",approve("selected-provider"));
  let selected = await eventually(() => log("github-selected-provider-confirmed"),"Selected provider canary unavailable");
  assert.deepEqual(selected.counts,{ github:0,"selected-provider-aws":0 });
  const directPat = docker("exec",compose("ps","-q","edge"),"node","-e",`const f=require("node:fs"),h=require("node:https");const x=h.request({
    host:"ordinary",port:8443,method:"POST",path:"/api/v1/github-setups/probe/protected-pat?workspaceId=fixture-agents",
    cert:f.readFileSync("/run/github-edge/upstream.crt"),key:f.readFileSync("/run/github-edge/upstream.key"),
    ca:f.readFileSync("/run/github-edge/ordinary-ca.crt")},r=>{r.resume();process.stdout.write(String(r.statusCode))});x.end("{}");`);
  assert.equal(directPat,"404");
  let denials = { ...active.active,ordinaryPat:"denied" };
  async function activate(phase: "independent-pat" | "agent-execution" | "knowledge-ingestion" | "restart-recovery",
    withStaleEvidence?: () => Promise<void>) {
    const approval = approve(phase);
    const host = inspectHost();
    const at = Date.now(), recorded = githubActivationEvidence.parse({ version:2,deploymentDigest:deployment.digest,
      bootNonce:boot.bootstrap.nonce,approvalId:approval.approvalId,phase:approval.phase,runId:approval.runId,
      bootStartedAt:boot.bootstrap.startedAt,observedAt:at,expiresAt:at+300_000,
      prestartDigest:boot.bootstrap.prestartDigest,host,selectedProviderDigest:selected.digest,active:denials,authenticated });
    const signature = sign(null,Buffer.from(canonicalJson(["agentcontext-github-isolation-evidence-v3",recorded])),
      reviewer.privateKey).toString("base64url");
    if (withStaleEvidence) {
      await put("worker/phase-approval.json",approval);
      await withStaleEvidence();
    }
    await put("worker/activation.json",{ ...recorded,signature });
    if (!withStaleEvidence) await put("worker/phase-approval.json",approval);
    await eventually(() => assert.equal(log("github-acceptance-phase").phase,phase),"Fixture operating phase unavailable");
  }
  await activate("independent-pat");
  stage.name = "protected PAT admission";
  const query = "?workspaceId="+fixed.agentWorkspaceId;
  const created = await browser("/api/v1/github-setups"+query,{ operationId:"fixture-pat",authentication:"github-fine-grained-token",
    expiresAt:Date.now()+3600_000 },headers);
  assert.equal(created.status,201);
  const setup = apiContract.createGitHubSetup.responses[201].parse(created.data).data;
  const endpoint = "/api/v1/github-setups/"+setup.id+"/protected-pat"+query;
  const admission = { setupRevision:setup.setupRevision,accessRevision:setup.accessRevision,token:pat };
  assert.equal((await browser(endpoint,admission,{ ...headers,origin:"https://untrusted.example.test" })).status,403);
  assert.equal((await browser(endpoint,admission,{ ...headers,cookie:"" })).status,401);
  const submitted = await browser(endpoint,admission,headers);
  assert.equal(submitted.status,200);
  assert.ok(!JSON.stringify(submitted.data).includes(pat));
  async function call<K extends keyof typeof apiContract>(operation: K,params: Record<string,string>,body?: object,status = 200) {
    const path = apiContract[operation].path.replace(/:(\w+)/gu,(_match,key: string) => encodeURIComponent(params[key]!));
    const reply = await browser(path,body,headers);
    assert.equal(reply.status,status,operation);
    return reply.data;
  }
  async function connector(workspaceId: string,admitted: typeof setup) {
    const endpoint = "/api/v1/github-setups/"+admitted.id+"/operations?workspaceId="+workspaceId;
    let current = admitted;
    for (const body of [
      { operation:"select",repositoryIds:[60] },{ operation:"verify" },
      { operation:"enroll",workspaceId,repositoryIds:[60] },{ operation:"activate",workspaceId }
    ]) {
      const response = await browser(endpoint,{ ...body,setupRevision:current.setupRevision,accessRevision:current.accessRevision },headers);
      assert.equal(response.status,200,body.operation+" fixture connector");
      const result = apiContract.operateGitHubSetup.responses[200].parse(response.data).data;
      assert.equal(result.kind,"status");
      current = result.setup;
    }
    assert.equal(current.credentialStatus,"active");
    return current.id;
  }
  stage.name = "canonical protected connector activation";
  const agentConnector = await connector(fixed.agentWorkspaceId,apiContract.submitGitHubPat.responses[200].parse(submitted.data).data);
  const knowledgeQuery = "?workspaceId="+fixed.knowledgeWorkspaceId;
  const createdKnowledge = await browser("/api/v1/github-setups"+knowledgeQuery,{
    operationId:"fixture-pat-knowledge",authentication:"github-fine-grained-token",expiresAt:Date.now()+3600_000
  },headers);
  assert.equal(createdKnowledge.status,201);
  const knowledgeSetup = apiContract.createGitHubSetup.responses[201].parse(createdKnowledge.data).data;
  const knowledgePat = await browser("/api/v1/github-setups/"+knowledgeSetup.id+"/protected-pat"+knowledgeQuery,{
    setupRevision:knowledgeSetup.setupRevision,accessRevision:knowledgeSetup.accessRevision,token:pat
  },headers);
  assert.equal(knowledgePat.status,200);
  const knowledgeConnector = await connector(fixed.knowledgeWorkspaceId,
    apiContract.submitGitHubPat.responses[200].parse(knowledgePat.data).data);
  stage.name = "permanent withdrawal after an applicable key changes";
  const pinnedKey = get("worker/source.key");
  const pinnedStatus = "/api/v1/github-setups/"+agentConnector+query;
  assert.equal((await browser(pinnedStatus,undefined,headers)).status,200);
  await put("worker/source.key",("changed synthetic signing key"));
  await eventually(async()=>assert.equal((await browser(pinnedStatus,undefined,headers)).status,404),
    "A changed signing key did not withdraw the phase");
  await put("worker/source.key",pinnedKey+"\n");
  assert.equal((await browser(pinnedStatus,undefined,headers)).status,404);
  stage.name = "approval arrives before matching activation evidence";
  const physicalBeforePhase = compose("logs","protected").match(/"event":"fixture-transport"/gu)?.length ?? 0;
  await activate("knowledge-ingestion",async () => {
    await wait(1250);
    assert.equal(log("github-acceptance-phase").phase,"independent-pat");
    assert.equal((await browser(pinnedStatus,undefined,headers)).status,404);
    assert.equal(compose("logs","protected").match(/"event":"fixture-transport"/gu)?.length ?? 0,physicalBeforePhase);
  });
  const physical = () => compose("logs","--no-log-prefix","protected").split("\n").filter(line=>line.includes('"event":"fixture-transport"')).length;
  function verifyCanonicalBeforeDispatch(phase:string,operation:"execute"|"snapshot") {
    const events = compose("logs","--no-log-prefix","protected").split("\n")
      .filter(line=>line.startsWith('{"event":')).map(line=>JSON.parse(line));
    const start = events.findIndex(event=>event.event === "github-acceptance-phase" && event.phase === phase);
    assert.ok(start >= 0);
    const first = events.slice(start+1).find(event=>["github-canonical-isolation","fixture-transport"].includes(event.event));
    assert.equal(first?.event,"github-canonical-isolation");
    assert.equal(first?.phase,phase);
    assert.equal(first?.operation,operation);
  }
  async function withDenials<T>(event:string,work:()=>Promise<T>) {
    const before = physical();
    const operation = work();
    void operation.catch(()=>{});
    await Promise.race([
      eventually(()=>log(event,"ordinary"),"Authenticated scope probes unavailable"),
      operation.then(value => {
        const execution = apiContract.startAgentRun.responses[202].safeParse(value);
        const observed = compose("logs","--no-log-prefix","ordinary").split("\n")
          .filter(line=>line.includes('"event":"fixture-agent-scope-probe"')).slice(-3);
        const status = execution.success ? { status:execution.data.data.status,failure:execution.data.data.failureCode } : null;
        assert.fail(JSON.stringify({ stage:"action completed before scope probes",status,observed }));
      })
    ]);
    assert.equal(physical(),before,"A rejected authenticated request entered the provider");
    await put("common/"+event,"verified");
    return operation;
  }
  stage.name = "signed Knowledge acquisition";
  const knowledge = { id:fixed.knowledgeWorkspaceId };
  const saved = apiContract.createSource.responses[201].parse(await call("createSource",knowledge,{
    type:"git",name:"Fixture source",connectorId:knowledgeConnector,
    configuration:{ repository:"60",branch:"main",directory:"docs",filePaths:[],extensions:[".md"] }
  },201)).data;
  const binding = { ...knowledge,sourceId:saved.id };
  const sync = apiContract.syncSource.responses[200].parse(
    await withDenials("fixture-active-source-denial",()=>call("syncSource",binding,{}))).data;
  assert.equal(sync.outcome,"created");
  verifyCanonicalBeforeDispatch("knowledge-ingestion","snapshot");
  const snapshots = apiContract.listSourceSnapshots.responses[200].parse(await call("listSourceSnapshots",binding)).data;
  assert.ok(snapshots.length && snapshots.every(snapshot => snapshot.metadata.trust === "untrusted-external"));
  assert.ok(Number(fixtureDatabase("admin",`return scoped.knowledge_snapshots.countDocuments(
    ${JSON.stringify({ workspaceId:fixed.knowledgeWorkspaceId,githubAcquisition:{ $exists:true } })});`)) > 0);

  stage.name = "protected Knowledge publication and citation";
  assert.ok(sync.job);
  await call("runIngestionJob",{ ...knowledge,jobId:sync.job.id },{});
  const collection = apiContract.createCollection.responses[201].parse(await call("createCollection",knowledge,{
    name:"Fixture evidence",description:"",tags:[]
  },201)).data;
  const refinement = apiContract.createRefinementSession.responses[201].parse(await call("createRefinementSession",knowledge,{
    ingestionJobId:sync.job.id,title:"Architecture evidence",objective:"Record repository architecture"
  },201)).data;
  const refinementPath = { ...knowledge,sessionId:refinement.session.id };
  const draft = apiContract.generateRefinementDraft.responses[200].parse(await call("generateRefinementDraft",refinementPath,{
    expectedVersion:refinement.version
  })).data;
  const reviewed = apiContract.reviewRefinementDraft.responses[200].parse(await call("reviewRefinementDraft",refinementPath,{
    expectedVersion:draft.version
  })).data;
  const document = apiContract.convertRefinementSession.responses[201].parse(await call("convertRefinementSession",refinementPath,{
    collectionId:collection.id,title:"Architecture evidence",slug:"architecture-evidence",description:"",tags:[],
    changeSummary:"Review repository evidence",expectedVersion:reviewed.version
  },201)).data;
  const review = apiContract.submitPublicationReview.responses[201].parse(await call("submitPublicationReview",{
    ...knowledge,documentId:document.id
  },{ expectedRevisionId:document.currentDraftRevisionId },201)).data;
  const reviewPath = { ...knowledge,reviewId:review.id };
  const approvalForPublication = apiContract.approvePublicationReview.responses[200].parse(await call("approvePublicationReview",reviewPath,{
    expectedVersion:review.version
  })).data;
  await call("publishReview",reviewPath,{ expectedVersion:approvalForPublication.version });
  const search = apiContract.searchKnowledge.responses[200].parse(await call("searchKnowledge",knowledge,{
    query:"architecture",strategy:"lexical",topK:4
  })).data;
  const citation = search.find(match => match.citation.documentId === document.id)?.citation;
  assert.ok(citation);
  const disclosed = apiContract.getCitation.responses[200].parse(await call("getCitation",{
    ...knowledge,documentId:document.id,revisionId:citation.revisionId,chunkId:citation.chunkId
  })).data;
  assert.deepEqual(disclosed.provenance.filter(item => item.type === "source").map(item => item.referenceId).sort(),
    snapshots.map(item => item.id).sort());

  stage.name = "authenticated retained source integrity";
  const filter = { organisationId:fixed.organisationId,workspaceId:fixed.knowledgeWorkspaceId,id:snapshots[0]!.id };
  const denied = fixtureDatabase("ordinary",`const retained = scoped.knowledge_snapshots, filter = ${JSON.stringify(filter)};
    const original = retained.findOne(filter);
    if (!original?.githubAcquisition) throw new Error("Expected a retained acquisition");
    const deny = action => {
      try { action(); }
      catch (error) { if (error.code === 13) return true; throw error; }
      return false;
    };
    const proofs = [
      deny(() => retained.updateOne(filter,{ $unset: { githubAcquisition: "" } })),
      deny(() => retained.deleteOne(filter)),
      deny(() => scoped.workspace_modes.updateOne({ workspaceId:filter.workspaceId },{ $set: { status:"active",authorityRevision:1 } }))
    ];
    const id = "unsigned-source-downgrade";
    retained.insertOne({ ...filter,id,schemaVersion:original.schemaVersion,revision:original.revision,bindingVersion:9000,ordinal:9000,
      value:{ ...original.value,id,metadata:{ ...original.value.metadata,trust:"trusted" } } });
    return proofs;`);
  assert.deepEqual(denied,[true,true,true]);
  assert.deepEqual(apiContract.listSourceSnapshots.responses[200].parse(await call("listSourceSnapshots",binding)).data,snapshots);
  assert.deepEqual(apiContract.getCitation.responses[200].parse(await call("getCitation",{
    ...knowledge,documentId:document.id,revisionId:citation.revisionId,chunkId:citation.chunkId
  })).data,disclosed);

  console.log(JSON.stringify({ event:"fixture-knowledge-verified",candidate,signedSource:true,
    publishedCitation:true,authenticatedSourceDowngrade:"denied" }));

  stage.name = "permanent withdrawal of the observed activation";
  const withdrawnEvidence = get("worker/activation.json");
  const managementStatus = "/api/v1/github-setups/"+knowledgeConnector+knowledgeQuery;
  assert.equal((await browser(managementStatus,undefined,headers)).status,200);
  const beforeWithdrawal = physical();
  docker("exec",box,"rm","--","/fixture/worker/activation.json");
  await eventually(async()=>assert.equal((await browser(managementStatus,undefined,headers)).status,404),
    "Removing activation evidence did not withdraw the phase");
  await put("worker/activation.json",withdrawnEvidence);
  assert.equal((await browser(managementStatus,undefined,headers)).status,404);
  assert.equal(physical(),beforeWithdrawal);

  await activate("agent-execution");
  stage.name = "protected Agent Builder and execution";
  const agent = { id:fixed.agentWorkspaceId };
  const templates = apiContract.listAgentTemplates.responses[200].parse(await call("listAgentTemplates",agent)).data;
  assert.equal(templates.versions[0]?.configurable,true,"The admitted repository must be available to Agent Builder");
  const selectedTemplate = templates.versions[0]!;
  const profile = apiContract.publishAgentProfile.responses[200].parse(await call("publishAgentProfile",agent,{
    profileId:null,expectedVersionId:null,expectedRevision:0,fromTemplate:{ template:{ id:selectedTemplate.id,version:selectedTemplate.version },
      generation:templates.generation,optionalTools:[],optionalSkills:[],inputs:{ name:"Fixture investigator",connectorId:agentConnector,repositoryIds:["60"] } }
  })).data;
  const run = apiContract.startAgentRun.responses[202].parse(await withDenials("fixture-active-agent-denials",()=>call("startAgentRun",agent,{
    agentProfileId:profile.id,expectedProfileVersionId:profile.currentVersionId,expectedGeneration:templates.generation,
    idempotencyKey:"fixture-graph",repositoryQuestion:{ question:"Review the repository architecture" }
  },202))).data;
  if (run.status !== "succeeded") {
    const failure = { failure:run.failureCode,status:run.status };
    let observations: unknown;
    try { observations = fixtureDatabase("admin",`return scoped.exec_traces.find(${JSON.stringify({
      workspaceId:fixed.agentWorkspaceId,executionId:run.id
    })}).sort({ "value.sequence":-1 }).limit(12).toArray().map(({ value }) => ({
      kind:value.detail.kind,stage:value.detail.stage,state:value.detail.state,failure:value.detail.failure
    }));`); } catch { observations = "trace query unavailable"; }
    const upstream = compose("logs","--no-log-prefix","protected").split("\n").filter(line => line.includes('"event":"fixture-transport"')).length;
    assert.fail(JSON.stringify({ ...failure,observations,fixtureRequests:upstream }));
  }
  stage.name = "protected Agent result publication";
  verifyCanonicalBeforeDispatch("agent-execution","execute");
  const report = apiContract.getRepositoryInvestigation.responses[200].parse(await call("getRepositoryInvestigation",{ ...agent,executionId:run.id })).data;
  assert.equal(report.synthetic,true,"The fixture report must identify its synthetic observations");
  assert.equal(report.repositoryId,60);
  stage.name = "protected Agent result history and trace";
  const journal = apiContract.readRunEvents.responses[200].parse(await call("readRunEvents",{ ...agent,executionId:run.id })).data;
  assert.ok(journal.events.length);
  const history = apiContract.listAgentRuns.responses[200].parse(await call("listAgentRuns",agent)).data;
  assert.ok(history.runs.some(item => item.id === run.id));
  const trace = apiContract.readExecutionTrace.responses[200].parse(await call("readExecutionTrace",{ ...agent,executionId:run.id })).data;
  assert.equal(trace.retainedCounts.invocations,4);
  const original = log("github-observation-baseline").original;

  stage.name = "dedicated original PAT observation";
  await put("worker/fixture.pat-expired","fixture");
  const approval = approve("upstream-observation");
  const observation = { version:1,campaign:plan.campaign,deploymentDigest:deployment.digest,approvalId:approval.approvalId,
    runId:approval.runId,mechanism:"pat-expired",operatorActionReference:"synthetic-pat-expiry",original,
    providerExpiresAt:original.observedAt+1,deadline:Date.now()+120_000,maxAttempts:original.partition === "contents" ? 3 : 1 };
  const signature = sign(null,Buffer.from(canonicalJson(["agentcontext-github-upstream-observation-v1",observation as ModelJson])),
    operator.privateKey).toString("base64url");
  await put("worker/observation.json",{ ...observation,signature });
  await put("worker/observation-approval.json",approval);
  const observed = await eventually(() => log("github-upstream-observation"),"Dedicated observation did not complete");
  assert.deepEqual(observed.result,{ outcome:"expired-credential",dispatched:1 });
  assert.equal(observed.counts.github,1);
  stage.name = "operator-authorized recovery after an unclean worker exit";
  const originalBoot = boot.bootstrap.nonce, beforeRecovery = physical();
  docker("exec",box,"rm","--","/fixture/worker/phase-approval.json","/fixture/worker/activation.json",
    "/fixture/worker/observation.json","/fixture/worker/observation-approval.json");
  assert.throws(()=>docker("exec",box,"flock","--nonblock","--conflict-exit-code","73",
    "/fixture/socket/worker.lock","true"),error=>error instanceof Error && "status" in error && error.status === 73);
  compose("kill","-s","SIGKILL","protected");
  docker("exec",box,"test","-S","/fixture/socket/worker.sock");
  await put("common/prestart.json",probe("prestart-isolation"));
  await put("worker/bootstrap-approval.json",approve("recovery-bootstrap"));
  await put("worker/provider-approval.json",approve("recovery-provider"));
  compose("start","protected");
  boot = await eventually(() => {
    const recovered = log("github-protected-bootstrap");
    assert.notEqual(recovered.bootstrap.nonce,originalBoot);
    return recovered;
  },"The retained ledger rejected authorized recovery startup");
  const oldCanary = selected.digest;
  selected = await eventually(() => {
    const recovered = log("github-selected-provider-confirmed");
    assert.notEqual(recovered.digest,oldCanary);
    return recovered;
  },"The restarted worker did not verify its selected provider");
  active = probe("active-isolation");
  assert.equal(active.bootNonce,boot.bootstrap.nonce);
  assert.ok(Object.values(active.active).every(value => value === "denied"));
  denials = { ...active.active,ordinaryPat:"denied" };
  const recoveredAuthentication = probeAuthenticated();
  assert.equal(recoveredAuthentication.bootNonce,boot.bootstrap.nonce);
  assert.notEqual(recoveredAuthentication.digest,authenticated.digest);
  authenticated = recoveredAuthentication;
  await activate("restart-recovery");
  const recovered = apiContract.getRepositoryInvestigation.responses[200].parse(
    await call("getRepositoryInvestigation",{ ...agent,executionId:run.id })).data;
  assert.deepEqual(recovered,report);
  assert.equal(physical(),beforeRecovery);
  stage.name = "withdrawal after atomic channel token rotation";
  assert.equal((await browser(pinnedStatus,undefined,headers)).status,200);
  await put("channel/token",nextId());
  await eventually(async()=>assert.equal((await browser(pinnedStatus,undefined,headers)).status,404),
    "An atomic channel token replacement did not withdraw the phase");
  await put("channel/token",channelToken);
  assert.equal((await browser(pinnedStatus,undefined,headers)).status,404);
  assert.equal(physical(),beforeRecovery);
  console.log(JSON.stringify({ topology:"mutual-tls",mongo:"authenticated-replica-set",observedHost:"verified",boot:"verified",provider:"mongodb-fixture",
    bootstrapDenials:Object.keys(denials).length,authenticatedDenials:4,protectedPatAdmission:"verified",agent:"verified",
    signedSource:"verified",publishedCitation:"verified",authenticatedSourceDowngrade:"denied",
    stickyWithdrawal:"verified",keyWithdrawal:"verified",originalObservation:observed.result,
    canonicalAdmission:"verified",phaseInputOrdering:"verified",socketLock:"verified",channelRotation:"verified",
    restartRecovery:"verified",externalGitHubRequests:0 }));
} catch (error) {
  const location = error instanceof Error && error.stack?.match(/github-deployment-fixture\.mts:(\d+):\d+/u)?.[1];
  const safeMessage = error instanceof Error && error.message === "Fixture API returned invalid JSON" ? " "+error.message : "";
  console.error("Local GitHub deployment fixture stopped during "+stage.name,
    error instanceof assert.AssertionError ? "assertion: "+error.message : error instanceof Error ? error.name+safeMessage : "error",
    ...(location ? ["at fixture line "+location] : []));
  process.exitCode = 1;
} finally {
  const cleanup = (args:string[]) => { try { docker(...args); } catch { /* A partially provisioned resource can already be gone. */ } };
  if (composeReady) { try { compose("down","--remove-orphans"); } catch { process.exitCode = 1; } }
  for (const container of [mongo,box]) cleanup(["rm","-f",container]);
  for (const network of networksCreated) cleanup(["network","rm",network]);
  for (const name of volumesCreated) cleanup(["volume","rm",name]);
  const resolved = await realpath(temporary);
  if (dirname(resolved) !== await realpath(tmpdir()) || !basename(resolved).startsWith("m69e-deployment-")) {
    console.error("Fixture cleanup path does not match the disposable directory");
    process.exitCode = 1;
  } else {
    await rm(resolved,{ recursive:true,force:true });
  }
}
