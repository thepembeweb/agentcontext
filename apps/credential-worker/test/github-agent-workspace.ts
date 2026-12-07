import { expect } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { openDurableIam } from "../../api/src/durable-iam";
import type { GitHubAgentChannel } from "../../api/src/github-acceptance-graph";
import { client } from "../../api/test/knowledge-conformance";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { clock,type openFixture } from "./fixture";
import { fixtureCommit } from "./github-read-fixture";

type Fixture = Awaited<ReturnType<typeof openFixture>>;

export async function runGitHubAgentWorkspaceFixture(f: Fixture,channel: GitHubAgentChannel,connectorId: string,providerRequests: () => number) {
  const { organisationId,workspaceId } = f.actor;
  let sequence = 0;
  const server = await openDurableIam(testSettings(f.database),{
    organisationId,origin: "http://127.0.0.1:3000",clock,ids: { next: name => name+"-github-agent-"+ ++sequence },
    githubAgent: {
      workspaceId,repositories: [60],channel,observations: "fixture",
      // The fixed fixture clock governs the execution lease. Bound real local I/O separately.
      foregroundTimeout: () => AbortSignal.timeout(120_000)
    }
  });
  const call = client(server.app,{ cookie:"agentcontext_session="+f.sessionToken,"x-csrf-token":f.csrfToken });
  const p = { id:workspaceId };
  try {
    const listing = apiContract.listAgentTemplates.responses[200].parse(await call("listAgentTemplates",p)).data;
    const [template] = listing.versions;
    expect(template).toMatchObject({ id:"github-repository-investigation",version:1,configurable:true,executionMode:"controlled-graph" });
    expect((await call("getAgentTemplateVersion",{ ...p,templateId:template!.id,version:String(template!.version) }))).toBeDefined();
    const catalog = apiContract.getAgentCatalog.responses[200].parse(await call("getAgentCatalog",p)).data;
    expect(catalog.tools).toHaveLength(4);
    const inventory = apiContract.resourceLibrary.responses[200].parse(await call("resourceLibrary",p)).data;
    expect(inventory.choices.map(choice => [choice.member.connectorId,choice.member.providerResourceId])).toEqual([[connectorId,"60"]]);
    const selection = { template:{ id:template!.id,version:template!.version },generation:listing.generation,optionalTools:[],optionalSkills:[],
      inputs:{ name:"Approved repository investigation",connectorId,repositoryIds:["60"] } };
    const before = providerRequests();
    await call("validateAgentTemplate",p,{ ...selection,inputs:{ ...selection.inputs,repositoryIds:["61"] } },404);
    await call("validateAgentTemplate",p,selection);
    const profile = apiContract.publishAgentProfile.responses[200].parse(await call("publishAgentProfile",p,{
      profileId:null,expectedVersionId:null,expectedRevision:0,fromTemplate:selection
    })).data;
    const detail = apiContract.getProfileConfiguration.responses[200].parse(await call("getProfileConfiguration",{ ...p,agentId:profile.id })).data;
    expect(detail.effectiveReadiness.ready).toBe(true);
    expect(detail.versions[0]?.configuration?.connectorBindings[0]).toMatchObject({ connectorId,resourceIds:["60"] });
    expect(providerRequests()).toBe(before);
    const command = { agentProfileId:profile.id,expectedProfileVersionId:profile.currentVersionId,
      expectedGeneration:listing.generation,idempotencyKey:"github-agent-fixture",repositoryQuestion:{ question:"Review the repository architecture" } };
    const run = apiContract.startAgentRun.responses[202].parse(await call("startAgentRun",p,command,202)).data;
    const diagnostics = run.status === "succeeded" ? [] : (await f.db.collection("exec_traces")
      .find({ organisationId,workspaceId,executionId:run.id }).sort({ "value.sequence": -1 }).limit(15).toArray())
      .map(row => ({ kind:row.value.detail.kind,state:row.value.detail.state,reason:row.value.detail.reason,stage:row.value.detail.stage }));
    expect(run.status,JSON.stringify({ failureCode:run.failureCode,workerAttempts:run.workerAttempts,diagnostics })).toBe("succeeded");
    expect(providerRequests()).toBeGreaterThan(before);
    const after = providerRequests();
    const address = { ...p,executionId:run.id };
    expect(apiContract.listAgentRuns.responses[200].parse(await call("listAgentRuns",p)).data.runs.map(item => item.id)).toEqual([run.id]);
    const journal = apiContract.readRunEvents.responses[200].parse(await call("readRunEvents",address)).data;
    expect(journal.run.id).toBe(run.id);
    expect(journal.events.length).toBeGreaterThan(0);
    const trace = apiContract.readExecutionTrace.responses[200].parse(await call("readExecutionTrace",address)).data;
    expect(trace.executionId).toBe(run.id);
    expect(trace.retainedCounts.invocations).toBe(4);
    const report = apiContract.getRepositoryInvestigation.responses[200].parse(await call("getRepositoryInvestigation",address)).data;
    expect(report).toMatchObject({ synthetic:true,repositoryId:60,commitSha:fixtureCommit,path:"docs/README.md" });
    const replay = apiContract.startAgentRun.responses[202].parse(await call("startAgentRun",p,command,202)).data;
    expect(replay.id).toBe(run.id);
    expect(providerRequests()).toBe(after);

    const artifacts = f.db.collection("exec_content");
    const result = { organisationId,workspaceId,executionId:run.id,kind:"result" };
    await artifacts.updateOne(result,{ $set: { "value.summary":"Fabricated repository observation" } });
    await call("getRepositoryInvestigation",address,undefined,404);
    await artifacts.updateOne(result,{ $set: { "value.summary":report.summary } });
    expect(await call("getRepositoryInvestigation",address)).toEqual({ data:report });
    await f.db.collection("connector_activations").updateOne({ organisationId,workspaceId,id:connectorId },{ $set:{ status:"retired" } });
    await call("getRepositoryInvestigation",address,undefined,404);
    expect(providerRequests()).toBe(after);
  } finally { await server.close(); }
}
