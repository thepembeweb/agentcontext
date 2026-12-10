import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { IamState,MongoInfrastructure,applyMigrations } from "@agentcontext/adapters-mongodb";
import { configureVault,loadKeyring,mongoAdministration } from "@agentcontext/adapters-mongodb/secrets";
import { githubAcceptanceRoles } from "../../../packages/adapters-mongodb/src/github-acceptance-roles";
import { githubAcceptanceFenceRecords,githubIamFenceCollection } from "../../../packages/adapters-mongodb/src/github-iam-fence";
import { offlineGitHubPlan } from "../../credential-worker/src/github/acceptance-plan";
import { GitHubWorkloadDenied } from "@agentcontext/credential-worker/github-workload-channel";
import { startGitHubAcceptanceOrdinary } from "../src/github-acceptance-ordinary";
import { ScryptPasswordHasher } from "../src/security";

const clock = { now: () => new Date() };
const common = "/run/github-scope/";

async function seed() {
  const { githubCanaryReference } = await import("../../credential-worker/src/github/acceptance-provider");
  const { plan } = offlineGitHubPlan(JSON.parse(await readFile(common+"plan.json","utf8")));
  if (plan.version !== 2 || plan.provider !== "mongodb") throw new Error("Expected an isolated MongoDB fixture");
  const input = JSON.parse(await readFile("/run/provision/seed.json","utf8")) as {
    adminUri: string; database: string; password: string; marker: string; users: Record<string,string>;
  };
  const runtime = await MongoInfrastructure.open({ uri:input.adminUri,database:input.database,environment:"test" });
  try {
    await applyMigrations(runtime,clock);
    const provisioned = githubAcceptanceRoles(input.database,"mongodb");
    for (const [role,privileges] of Object.entries(provisioned)) await runtime.db.command({ createRole:role,privileges,roles:[] });
    const uses = {
      ordinary:["github-acceptance-ordinary"],authentication:["github-acceptance-authentication"],
      management:["github-acceptance-management","github-acceptance-vault-admission"],
      action:["github-acceptance-action","github-acceptance-vault-reader"]
    };
    for (const [user,roles] of Object.entries(uses)) await runtime.db.command({ createUser:user,pwd:input.users[user],roles });
    const { organisationId,agentWorkspaceId,knowledgeWorkspaceId } = plan.scope;
    const now = clock.now().toISOString(), passwordHash = await new ScryptPasswordHasher().hash(input.password);
    await runtime.transaction("fixture-initial-authority",async tx => {
      const state = new IamState(tx,organisationId), base = { organisationId,schemaVersion:1 as const };
      for (const record of githubAcceptanceFenceRecords(organisationId,[agentWorkspaceId,knowledgeWorkspaceId])) {
        await tx.collection<typeof record>(githubIamFenceCollection).insertOne(record);
      }
      await state.insert("iam_organisations",{ schemaVersion:1,id:organisationId,name:"Fixture",slug:"fixture",status:"active",
        createdAt:now,updatedAt:now,connectorPolicy:{ allowIndependentConnectors:true },
        publicationPolicy:{ requireIndependentReview:false },revision:1,fence:1,singleton:"organisation" });
      await state.insert("iam_accounts",{ ...base,id:"fixture-owner",email:"owner@example.test",organisationRole:"organisation-owner",
        displayName:"Local fixture owner",status:"active",mustChangePassword:false,createdAt:now,updatedAt:now,lastLoginAt:null });
      await state.insert("iam_credentials",{ ...base,userId:"fixture-owner",credentialVersion:1,passwordChangedAt:now,passwordHash });
      for (const [workspaceId,type] of [[agentWorkspaceId,"agent"],[knowledgeWorkspaceId,"knowledge"]] as const) {
        await state.insert("iam_workspaces",{ ...base,id:workspaceId,name:workspaceId,nameKey:workspaceId,description:"",
          type,publicationPolicy:"allow-owner-self-approval",createdBy:"fixture-owner",createdAt:now,updatedAt:now });
        await state.insert("iam_memberships",{ ...base,workspaceId,userId:"fixture-owner",id:workspaceId+"-owner",status:"active",
          role:"owner",createdAt:now,updatedAt:now,createdBy:"fixture-owner" });
        await state.insert("workspace_modes",{ ...base,workspaceId,mode:"independent",status:"active",generation:1,revision:1,
          fence:1,dependencyRevision:1,authorityRevision:1 });
      }
    });
    const keys = await loadKeyring({ directory:"/run/vault",active:"fixture-v1",retained:[] });
    await configureVault(runtime,"fixture",keys,clock,"initialize","fixture-v1");
    await mongoAdministration(runtime,"fixture",keys,clock).store(githubCanaryReference(plan),
      { authentication:"github-installation",privateKey:input.marker },true);
  } finally { await runtime.close(); }
}

async function protectedHost() {
  const { startGitHubAcceptanceWorker } = await import("../src/github-acceptance-worker");
  const { readFixture } = await import("../../credential-worker/test/github-read-fixture");
  const repository = readFixture("# Architecture\n\nThe fixture service separates authentication and repository reads.\n");
  const pat = (await readFile("/run/github-worker/fixture.pat","utf8")).trim();
  let physical = 0;
  await startGitHubAcceptanceWorker(process.env,async (url,request) => {
    console.log(JSON.stringify({ event:"fixture-transport",physical:++physical }));
    if (url.origin !== "https://api.github.com" || request.method !== "GET") throw new Error("Unexpected fixture transport request");
    if (new Headers(request.headers).get("authorization") !== "Bearer "+pat) return new Response(null,{status:401});
    if (await readFile("/run/github-worker/fixture.pat-expired").then(() => true,error => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
      throw error;
    })) return new Response(null,{ status:401 });
    if (url.pathname === "/user") return Response.json({ id:50,login:"fixture-owner" });
    if (url.pathname === "/user/repos") return Response.json([repository.repository]);
    if (url.pathname === "/repositories/60") return Response.json(repository.repository);
    return repository.send(async () => new Response(null,{ status:404 }))(url,request);
  },"isolated-fixture");
}

const operation = process.argv[2];
if (operation === "seed") await seed();
else if (operation === "protected") await protectedHost();
else if (operation === "ordinary") {
  process.argv.splice(2,1);
  await startGitHubAcceptanceOrdinary("fixture",channel => {
    let checkedAgent = false,checkedSource = false;
    async function mark(event: string,deadline: number) {
      console.log(JSON.stringify({ event }));
      while (Date.now() < deadline) {
        try { await readFile(common+event); return; }
        catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
        await sleep(100);
      }
      throw new Error("Fixture isolation accounting unavailable");
    }
    return { ...channel,
      async execute(proof,input,control) {
        if (!checkedAgent) {
          checkedAgent = true;
          assert.equal((await channel.health(control)).stage,"operational");
          const ordinal = input.receipt.ordinal + 1;
          const probes = [
            ["connector",{ ...input,connectorId:"fixture-unbound-connector" }],
            ["repository",{ ...input,arguments:{ ...input.arguments,repositoryId:61 } }],
            ["receipt",{ ...input,receipt:{ ...input.receipt,ordinal,attemptId:input.receipt.invocationId+":a"+ordinal } }]
          ] as const;
          for (const [scope,request] of probes) {
            await assert.rejects(channel.execute(proof,request,control),error => {
              const denied = error instanceof GitHubWorkloadDenied;
              console.log(JSON.stringify({ event:"fixture-agent-scope-probe",scope,denied }));
              return denied;
            });
          }
          assert.equal((await channel.health(control)).stage,"operational");
          await mark("fixture-active-agent-denials",control.deadline);
        }
        return channel.execute(proof,input,control);
      },
      async snapshot(proof,input,control) {
        if (!checkedSource) {
          checkedSource = true;
          assert.equal((await channel.health(control)).stage,"operational");
          await assert.rejects(channel.snapshot(proof,{ ...input,sourceRevision:input.sourceRevision+1 },control),
            GitHubWorkloadDenied);
          assert.equal((await channel.health(control)).stage,"operational");
          await mark("fixture-active-source-denial",control.deadline);
        }
        return channel.snapshot(proof,input,control);
      }
    };
  });
} else throw new Error("Invalid local fixture command");
