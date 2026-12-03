import { randomUUID } from "node:crypto";
import { apiContract } from "@agentcontext/contracts";
import { IamState, MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { modelId } from "@agentcontext/adapters-openai";
import { clock,timestamp } from "../../../packages/adapters-mongodb/test/fixtures";
import { openDurableExecution } from "../src/durable-execution";
import { fixture,identity } from "./iam-fixture";
import { credentials,login } from "./iam-conformance";

export const limits = { maxSteps: 30,maxDurationMs: 60000,maxToolInvocations: 2,maxRetries: 3,maxTotalTokens: 600000,maxCostUsdMicros: 1000000 };
export async function startFixture(member = false) {
  const f = await fixture();
  try {
    const admin = await login(f.app);
    let headers = admin;
    const created = await f.app.inject({ method: "POST",url: apiContract.createWorkspace.path,headers: admin,
      payload: { type: "agent",name: "Durable execution",description: "" } });
    const workspaceId = apiContract.createWorkspace.responses[201].parse(created.json()).data.id;
    let membershipId = "";
    if (member) {
      const added = await f.app.inject({ method: "POST",url: "/api/v1/workspaces/"+workspaceId+"/members",headers: admin,
        payload: { email: "worker@example.test",role: "owner" } });
      const createdMember = apiContract.addMember.responses[201].parse(added.json()).data;
      membershipId = createdMember.membership.id;
      const temporary = await login(f.app,createdMember.user.email,createdMember.temporaryPassword);
      const rotated = await f.app.inject({ method: "POST",url: apiContract.changePassword.path,headers: temporary,
        payload: { currentPassword: createdMember.temporaryPassword,newPassword: "Controlled-member-secret" } });
      headers = credentials(rotated);
    }
    const actor = await identity(f,headers.cookie,workspaceId);
    await f.runtime.transaction("execution-fixtures",async tx => {
      const state = new IamState(tx,actor.organisationId);
      const scope = { organisationId: actor.organisationId,workspaceId,schemaVersion: 1 };
      const audit = { createdBy: actor.principalId,createdAt: timestamp };
      const archetype = { id: "knowledge",version: 1 };
      await state.insert("profile_bindings",{ ...scope,id: "agent",revision: 1,value: { organisationId: actor.organisationId,workspaceId,id: "agent",
        name: "Agent",description: "",status: "active",currentVersionId: "version-1",...audit,updatedAt: timestamp } });
      await state.insert("profile_versions",{ ...scope,value: { id: "version-1",agentProfileId: "agent",version: 1,...audit,archetype,
        skills: [],tools: [],modelConfiguration: { providerId: "openai",modelId,providerConfigurationVersion: 1,maxOutputTokens: 128 },
        policyReferences: [],connectorBindings: [],knowledgeScopes: [],executionLimits: limits } });
      await state.insert("exec_definitions",{ ...scope,kind: "archetype",value: { ...archetype,...audit,name: "Controlled knowledge",
        status: "active",description: "",category: "knowledge",graph: { id: "graph-knowledge",version: 1 },supportedCapabilities: ["knowledge"],requiredCapabilities: [] } });
    });
    const open = (runtime: MongoInfrastructure, who = actor) => openDurableExecution(runtime,who,1,{ clock,ids: { next: p => p+"-"+randomUUID() },ceilings: limits,
      providerId: "openai",modelId,model: { invoke: async () => { throw new Error("Admission must not dispatch"); } } });
    return { ...f,admin,headers,membershipId,actor,execution: await open(f.runtime),open };
  } catch (error) { await f.close(); throw error; }
}
