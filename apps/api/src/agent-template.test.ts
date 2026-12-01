import { expect, it, vi } from "vitest";
import { demoToolPolicies } from "@agentcontext/demo-runtime";
import { SyntheticLambdaData } from "@agentcontext/adapters-mock/execution";
import { InvestigationReportDto } from "@agentcontext/contracts/investigation";
import { TemplateConfigurationDto, TemplateVersionDto } from "@agentcontext/contracts";
import { TemplateRegistry, type TemplateConfiguration } from "@agentcontext/domain";
import { current, setupTrigger } from "./trigger-test-fixture";
import { fixture, owner, workspace } from "./graph-test-fixture";
import { incident, proposal, question, viewer, type F } from "./management-test-fixture";

async function configuration(f: F, kind: "knowledge" | "investigator"): Promise<TemplateConfiguration> {
  const list = (await f.state.management.templates(owner, workspace)).data;
  const p = await proposal(f, kind);
  const binding = p.composition.connectorBindings[0];
  return { template: { id: kind === "knowledge" ? "knowledge-assistant" : "lambda-insights", version: 1 }, generation: list.generation,
    inputs: { name: "  Reviewed profile  ", knowledgeScopes: [...p.composition.knowledgeScopes],
      ...(binding && { connectorId: binding.connectorId, resourceIds: [...binding.resourceIds] }) }, optionalTools: [], optionalSkills: [] };
}
const create = (fromTemplate: TemplateConfiguration) => ({ fromTemplate, profileId: null, expectedRevision: 0, expectedVersionId: null });

it("runs the pinned Insights graph through its governed tools and audits the immutable source", async () => {
  const provider = new SyntheticLambdaData(), issued = vi.spyOn(provider, "configuration");
  const f = await fixture({ investigation: incident, normalEntry: true, lambdaData: provider }), m = f.state.management;
  const q = await configuration(f,"investigator"), review = await m.validateTemplate(owner,workspace,q);
  expect(review.data.profile?.composition.connectorBindings[0]).toMatchObject({resourceIds:q.inputs.resourceIds, regions:["eu-west-1"]});
  expect(review.data.readiness).toMatchObject({issues:[],principalEligible:true,connectorReady:true});
  const profile = await m.publish(owner,workspace,create(q));
  const detail = await m.detail(owner,workspace,profile.id);
  expect(detail.versions[0]).toMatchObject({sourceTemplate:q.template, configuration:review.data.profile!.composition});
  expect(detail.versions[0]?.configuration).not.toHaveProperty("sourceTemplate");
  const audit = (await f.state.identity.audit.listByOrganisation(owner.organisationId)).find(a => a.resourceId === profile.id);
  expect(audit).toMatchObject({action:"agent:create",requestId:owner.requestId,metadata:{templateId:q.template.id,templateVersion:1,profileVersion:1,profileVersionId:profile.currentVersionId}});
  expect(JSON.stringify(audit)).not.toContain(q.inputs.resourceIds![0]);
  await f.process();
  const run = await f.state.executionService.create(owner,workspace,{agentProfileId:profile.id,investigation:incident});
  expect(run.compositionSnapshot).toMatchObject({graph:{id:"graph-investigator",version:2},agentProfileVersionId:profile.currentVersionId,tools:review.data.profile!.composition.tools});
  expect(await f.process()).toBe("processed");
  expect(InvestigationReportDto.parse(await f.state.executionService.getResult(owner,workspace,run.id)).evidence.length).toBeGreaterThan(0);
  expect(issued).toHaveBeenCalled();
  issued.mockClear();
  await f.state.toolPolicies.save(owner, workspace, { ...demoToolPolicies.reviewConfiguration, agentProfileId: profile.id }, current);
  const restricted = await f.state.executionService.create(owner, workspace, { agentProfileId: profile.id, investigation: incident });
  expect(await f.process()).toBe("processed");
  expect((await f.state.executionRepository.findById(restricted.id))?.terminalOutcome).toMatchObject({status:"failed",code:"TOOL_APPROVAL_REQUIRED"});
  expect(issued).not.toHaveBeenCalled();
});

it.each(["connector","skill","collection"] as const)("rechecks %s authority before template publication", async kind => {
  const f = await fixture(kind === "connector" ? { investigation:incident } : { question }), m = f.state.management;
  const q = await configuration(f,kind === "connector" ? "investigator" : "knowledge");
  const reviewed = await m.validateTemplate(owner,workspace,q);
  expect(reviewed.data.profile).toBeTruthy();
  const before = await f.state.agentService.list(workspace, owner);
  const subject = {subjectId: owner.principalId, subjectType:"user" as const, effect:"deny" as const,expiresAt:null};
  if (kind === "collection") await f.state.resourceGrants.add({...owner,principalId:"user-maya"},"workspace-checkout",{...subject,resourceType:"knowledge-collection",resourceId:"collection-checkout",actions:["knowledge:read"]});
  else if (kind === "skill") await f.state.resourceGrants.add(owner,workspace,{...subject,resourceType:"skill",resourceId:"answer-published-knowledge",actions:["skill:read"]});
  else await f.state.resourceGrants.add(owner,workspace,{...subject,resourceType:"connector",resourceId:q.inputs.connectorId!,actions:["connector:read"]});
  expect(reviewed.current()).toBe(false);
  await expect(m.publish(owner,workspace,create(q))).rejects.toThrow();
  expect(await f.state.agentService.list(workspace,owner)).toEqual(before);
  if (kind === "skill") expect((await m.templateVersion(owner,workspace,q.template)).data).toMatchObject({supported:false,configurable:false,requiredSkills:[]});
});

it("rejects substitution, cross-scope access, stale generation and session loss at commit", async () => {
  const f = await fixture({question}), m = f.state.management, q = await configuration(f,"knowledge");
  for (const bad of [
    {...q, template:{...q.template,version:9}}, {...q,generation:q.generation+1}, {...q,inputs:{}},
    {...q,inputs:{...q.inputs,connectorId:"other"}}, {...q,optionalTools:[{id:"lambda-logs",version:1}]},
    {...q,optionalSkills:[{id:"answer-published-knowledge",version:2}]},
    {...q,inputs:{...q.inputs,knowledgeScopes:[{type:"workspace",workspaceId:"workspace-platform"}]}},
    {...q, inputs:{...q.inputs,maxOutputTokens:200000}}, {...q,tools:[]}, {...q,archetype:{id:"workflow",version:1}},
    {...q, inputs:{...q.inputs,graph:"replacement"}}, {...q, inputs:{...q.inputs, name:1}}
  ]) await expect(m.publish(owner,workspace,create(bad as TemplateConfiguration))).rejects.toThrow();
  await expect(m.publish(viewer,workspace,create(q))).rejects.toThrow();
  await expect(m.templates({...owner,organisationId:"another-org"},workspace)).rejects.toThrow();
  await expect(m.validateTemplate(owner,"workspace-checkout",q)).rejects.toThrow();
  const before = await f.state.agentService.list(workspace, owner);
  const commit = f.state.compositionRepository.commitManagement.bind(f.state.compositionRepository);
  let live = true;
  vi.spyOn(f.state.compositionRepository,"commitManagement").mockImplementationOnce(write => {live = false; return commit(write);});
  await expect(m.publish(owner,workspace,create(q),()=>live)).rejects.toThrow();
  expect(await f.state.agentService.list(workspace,owner)).toEqual(before);
});

it("registers two immutable versions and publishes a reviewed upgrade using the existing CAS", async () => {
  const base = await fixture({question}), q = await configuration(base,"knowledge");
  const {data:d} = await base.state.management.templateVersion(owner,workspace,q.template);
  const v1 = TemplateVersionDto.parse({...q.template, name:d.name, description:d.description,kind:d.kind, schemaVersion:1,archetype:d.archetype,
    inputs:d.inputs,requiredTools:d.requiredTools,optionalTools:d.optionalTools,defaultSkills:d.requiredSkills,optionalSkills:d.optionalSkills,...d.defaults});
  const v2 = structuredClone(v1); v2.version = 2;
  const field = v2.inputs.find(i => i.key === "description")!;
  field.defaultValue = "Reviewed second version";
  const register = (v: unknown) => TemplateVersionDto.parse(v);
  expect(() => new TemplateRegistry([v1,v1],register)).toThrow();
  const registry = new TemplateRegistry([v1,v2],register);
  field.defaultValue = "Mutation outside registry";
  expect(registry.exact({...q.template,version:3})).toBeNull();
  const f = await fixture({question,templates:registry}), m = f.state.management;
  const p = await m.publish(owner,workspace,create(q));
  expect(p.description).toBe("");
  const update = { fromTemplate:{...q,template:{...q.template,version:2}},profileId:p.id,expectedVersionId:p.currentVersionId,expectedRevision:1 };
  const newer = await m.publish(owner,workspace,update);
  expect(newer.description).toBe("Reviewed second version");
  await expect(m.publish(owner,workspace,update)).rejects.toThrow();
  const versions = (await m.detail(owner,workspace,p.id)).versions;
  expect(versions.map(v=>v.sourceTemplate?.version).sort()).toEqual([1,2]);
  expect((await m.validateTemplate(owner,workspace,q)).data.profile?.description).toBe("");
  const broken = structuredClone(v1); broken.requiredTools[0]!.version = 999;
  const incompatible = await fixture({question,templates:new TemplateRegistry([broken],register)});
  await expect(incompatible.state.management.publish(owner,workspace,create(q))).rejects.toThrow();
  expect(TemplateVersionDto.safeParse({...v1,inputs:[...v1.inputs,v1.inputs[0]]}).success).toBe(false);
  expect(TemplateVersionDto.safeParse({...v1,inputs:v1.inputs.map(i=>i.key==="maxOutputTokens"?{...i,defaultValue:i.maximum+1}:i)}).success).toBe(false);
});

it("previews an exact Scout target and rejects incompatible units without scheduling or writing consent", async () => {
  const f = await setupTrigger({kind:"webhook"}), m = f.s.management;
  const grant = f.access.targets.find(t=>t.capability === "cloudwatch:metrics" && t.providerResourceId.endsWith(":checkout"))!;
  const id = "agent-lambda-scout", version = id + "-v2";
  const consent = await f.s.connectorGovernance.create(f.issuer,workspace,f.connectorId,{expectedRevision:f.access.revision,
    principalId:f.principal.principalId,target:grant,expiresAt:Date.UTC(2026,0,15),authorisation:{kind:"background-consent",
    agentProfileId:id,agentProfileVersionId:version,selectionRevision:0,delegationId:null}},current);
  const before = (await f.s.triggers.list(f.principal,workspace,current)).data;
  const {generation} = (await m.templates(f.principal,workspace)).data;
  const binding = {agentProfileId:id,agentProfileVersionId:version,selectionRevision:0,consentIds:[consent.data.grants.at(-1)!.id]};
  const q = TemplateConfigurationDto.parse({ template:{id:"lambda-scout",version:1}, generation, optionalSkills:[], optionalTools:[],
    inputs:{ binding, schedule:{kind:"interval",minutes:15}, monitoring:{signal:"Duration",lookbackMinutes:15,periodSeconds:60},
      policy:{metric:"Duration",unit:"Milliseconds",lookbackMinutes:15,minSamples:1,baseline:null,rule:{id:"threshold",kind:"threshold",comparator:"gt",threshold:200}} }});
  expect((await m.validateTemplate(f.principal,workspace,q)).data.scout).toMatchObject({target:{resourceId:grant.providerResourceId},
    statistic:"p95",graph:{id:"graph-scout",version:2},tools:[{id:"lambda-metrics",version:2}]});
  await expect(m.validateTemplate(f.principal,workspace,{...q,inputs:{...q.inputs,policy:{...q.inputs.policy,unit:"Count"}}})).rejects.toThrow();
  await expect(m.publish(f.principal,workspace,create(q))).rejects.toThrow();
  expect((await f.s.triggers.list(f.principal,workspace,current)).data).toEqual(before);
  expect((await f.s.connectorGovernance.inspect(f.issuer,workspace,f.connectorId,current)).data.grants).toEqual(consent.data.grants);
  expect(f.enqueue).not.toHaveBeenCalled();
});
