import { expect, it, onTestFinished, vi } from "vitest";
import { TriggerAuthority } from "@agentcontext/application";
import { demoToolPolicies } from "@agentcontext/demo-runtime";
import { SyntheticLambdaData } from "@agentcontext/adapters-mock/execution";
import { InvestigationReportDto } from "@agentcontext/contracts/investigation";
import { TemplateConfigurationDto, TemplateVersionDto } from "@agentcontext/contracts";
import { lambdaScoutGraph, lambdaScoutTool, TemplateRegistry, type TemplateConfiguration, type TemplateVersion, type VersionedReference } from "@agentcontext/domain";
import { current, setupTrigger, triggerPlatform } from "./trigger-test-fixture";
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

async function definition(management: F["state"]["management"], ref: VersionedReference) {
  const { data } = await management.templateVersion(owner, workspace, ref);
  return TemplateVersionDto.parse({ ...ref, name: data.name, description: data.description, kind: data.kind,
    schemaVersion: 1, archetype: data.archetype, inputs: data.inputs, requiredTools: data.requiredTools,
    optionalTools: data.optionalTools, defaultSkills: data.requiredSkills, optionalSkills: data.optionalSkills, ...data.defaults });
}

function installVersions(definitions: TemplateVersion[]) {
  const versions = new TemplateRegistry(definitions, v => TemplateVersionDto.parse(v));
  // Mirror this installation in the built-in registry's listing as well as the injected exact lookup.
  const installed = versions.list();
  const listing = vi.spyOn(TemplateRegistry.prototype, "list").mockImplementation(() => structuredClone(installed));
  onTestFinished(() => listing.mockRestore());
  return versions;
}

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
  const v1 = await definition(base.state.management, q.template);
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

it.each(["V1 first", "V2 first"])("enforces exact tool sets and the independent runtime limits with %s", async order => {
  const base = await fixture({ investigation: incident });
  const q1 = await configuration(base, "investigator");
  const original = await definition(base.state.management, q1.template);
  const manual = await proposal(base, "investigator");
  const logs = original.optionalTools.find(ref => ref.id === "lambda-logs")!;
  const v1 = { ...original, optionalTools: [], optionalSkills: [] };
  const v2 = { ...v1, version: 2, requiredTools: [...v1.requiredTools, logs] };
  const versions = installVersions(order === "V1 first" ? [v1, v2] : [v2, v1]);
  const f = await fixture({ investigation: incident, templates: versions }), m = f.state.management;
  const q2 = { ...q1, template: { ...q1.template, version: 2 } };
  for (const [request, expected] of [[q1, v1], [q2, v2]] as const) {
    const review = (await m.validateTemplate(owner, workspace, request)).data;
    expect(review.readiness.issues).toEqual([]);
    expect(review.profile!.composition.tools.map(b => b.tool)).toEqual(expected.requiredTools);
  }
  const undeclared = { ...q1, optionalTools: [logs] };
  await expect(m.validateTemplate(owner, workspace, undeclared)).rejects.toThrow();
  await expect(m.publish(owner, workspace, create(undeclared))).rejects.toThrow();
  const first = await m.publish(owner, workspace, create(q1));
  const before = (await m.detail(owner, workspace, first.id)).versions[0]!;
  const upgrade = { ...create(q2), profileId: first.id, expectedVersionId: first.currentVersionId, expectedRevision: 1 };
  await m.publish(owner, workspace, upgrade);
  await expect(m.publish(owner, workspace, upgrade)).rejects.toThrow();
  const history = (await m.detail(owner, workspace, first.id)).versions;
  expect(history).toHaveLength(2);
  expect(history.find(v => v.sourceTemplate?.version === 1)).toEqual(before);
  for (const [ref, expected] of [[q1.template, v1], [q2.template, v2]] as const) {
    const version = history.find(v => v.sourceTemplate?.version === ref.version)!;
    expect(version.sourceTemplate).toEqual(ref);
    expect(version.configuration!.tools.map(b => b.tool)).toEqual(expected.requiredTools);
  }
  const originalReview = (await m.validateTemplate(owner, workspace, q1)).data.profile!;
  expect(before.configuration).toMatchObject(originalReview.composition);
  const legacy = await m.publish(owner, workspace, manual);
  expect((await m.detail(owner, workspace, legacy.id)).versions[0]).toMatchObject({ configuration: manual.composition });
});

it("rejects a registered metrics tool version outside the investigation runtime", async () => {
  const base = await fixture({ investigation: incident }), q = await configuration(base, "investigator");
  const original = await definition(base.state.management, q.template);
  const wrong = { ...original, version: 2, requiredTools: original.requiredTools.map(t => t.id === "lambda-metrics" ? { ...t, version: 1 } : t) };
  const f = await fixture({ investigation: incident, templates: installVersions([wrong, original]) });
  const request = { ...q, template: { ...q.template, version: 2 } };
  const review = (await f.state.management.validateTemplate(owner, workspace, request)).data;
  expect(review.profile).toBeNull();
  expect(review.readiness.runtimeAvailable).toBe(false);
  await expect(f.state.management.publish(owner, workspace, create(request))).rejects.toThrow();
});

async function scoutFixture(templates?: TemplateRegistry) {
  const f = await setupTrigger({kind:"webhook"}, false, undefined, await triggerPlatform(templates)), m = f.s.management;
  const grant = f.access.targets.find(t=>t.capability === "cloudwatch:metrics" && t.providerResourceId.endsWith(":checkout"))!;
  const id = "agent-lambda-scout", version = id + "-v2";
  const consent = await f.s.connectorGovernance.create(f.issuer,workspace,f.connectorId,{expectedRevision:f.access.revision,
    principalId:f.principal.principalId,target:grant,expiresAt:Date.UTC(2026,0,15),authorisation:{kind:"background-consent",
    agentProfileId:id,agentProfileVersionId:version,selectionRevision:0,delegationId:null}},current);
  const before = {
    triggers: (await f.s.triggers.list(f.principal, workspace, current)).data,
    executions: await f.rows(),
    grants: consent.data.grants
  };
  const { generation } = (await m.templates(f.principal, workspace)).data;
  const binding = {agentProfileId:id,agentProfileVersionId:version,selectionRevision:0,consentIds:[consent.data.grants.at(-1)!.id]};
  const q = TemplateConfigurationDto.parse({ template:{id:"lambda-scout",version:1}, generation, optionalSkills:[], optionalTools:[],
    inputs:{ binding, schedule:{kind:"interval",minutes:15}, monitoring:{signal:"Duration",lookbackMinutes:15,periodSeconds:60},
      policy:{metric:"Duration",unit:"Milliseconds",lookbackMinutes:15,minSamples:1,baseline:null,rule:{id:"threshold",kind:"threshold",comparator:"gt",threshold:200}} }});
  const effects = async () => ({
    triggers: (await f.s.triggers.list(f.principal, workspace, current)).data,
    executions: await f.rows(),
    grants: (await f.s.connectorGovernance.inspect(f.issuer, workspace, f.connectorId, current)).data.grants
  });
  return { f, m, q, grant, consent, before, effects };
}

it("previews an exact Scout target and rejects incompatible units without scheduling or writing consent", async () => {
  const { f, m, q, grant, before, effects } = await scoutFixture();
  expect((await m.validateTemplate(f.principal,workspace,q)).data.scout).toMatchObject({target:{resourceId:grant.providerResourceId},
    statistic:"p95",graph:{id:"graph-scout",version:2},tools:[{id:"lambda-metrics",version:2}]});
  await expect(m.validateTemplate(f.principal,workspace,{...q,inputs:{...q.inputs,policy:{...q.inputs.policy,unit:"Count"}}})).rejects.toThrow();
  await expect(m.publish(f.principal,workspace,create(q))).rejects.toThrow();
  expect(await effects()).toEqual(before);
  expect(f.enqueue).not.toHaveBeenCalled();
});

const logs = { id: "lambda-logs", version: 1 };
it.each(["save", "reset during handoff", "revoke before creation", "revoke before policy", "failed policy commit"] as const)(
  "enforces the reviewed Scout activation boundary with a virtual clock: %s", async scenario => {
    const { f, m, q, consent, before, effects } = await scoutFixture();
    const { s, principal } = f;
    const metrics = vi.spyOn(f.provider, "metrics"), logs = vi.spyOn(f.provider, "logs");
    const policy = q.inputs.policy!;
    const request = { ...q, inputs: { ...q.inputs, monitoring: { ...q.inputs.monitoring!, signal: "Errors" },
      policy: { ...policy, metric: "Errors", unit: "Count", rule: { ...policy.rule, id: "lambda-rule", threshold: 7 } } } };
    const preview = (await m.validateTemplate(principal, workspace, request)).data.scout!;
    expect(await effects()).toEqual(before);
    const { binding, schedule, monitoring } = preview;
    const createSchedule = () => s.triggers.create(principal, workspace, { ...binding, schedule, monitoring }, current, q.generation);
    const revoke = () => s.connectorGovernance.revoke(f.issuer, workspace, f.connectorId, binding.consentIds[0]!, consent.data.revision, current);
    const tick = async () => {
      f.advance(900000);
      await s.triggers.tick();
      await s.executionWorker.processNext();
    };
    const noDispatch = async () => {
      expect(await f.rows()).toHaveLength(0);
      expect(f.enqueue).not.toHaveBeenCalled();
      expect(metrics).not.toHaveBeenCalled();
      expect(logs).not.toHaveBeenCalled();
      expect(f.configuration).not.toHaveBeenCalled();
    };
    await noDispatch();
    if (scenario === "reset during handoff") {
      await f.runtime.load("lambda-investigation");
      const fresh = f.runtime.state;
      await fresh.stopWorker();
      await expect(fresh.management.validateTemplate(principal, workspace, request)).rejects.toThrow();
      await expect(fresh.triggers.create(principal, workspace, { ...binding, schedule, monitoring }, current, q.generation)).rejects.toThrow();
      expect((await fresh.triggers.list(principal, workspace, current)).data).toEqual([]);
      expect(await fresh.executionRepository.listByWorkspace(workspace)).toEqual([]);
      await noDispatch();
      return;
    }
    if (scenario === "revoke before creation") {
      await revoke();
      await expect(createSchedule()).rejects.toThrow();
      expect((await effects()).triggers).toHaveLength(before.triggers.length);
      await tick(); await noDispatch();
      return;
    }
    const { data: trigger } = await createSchedule();
    expect((await effects()).triggers).toHaveLength(before.triggers.length + 1);
    const inspect = async () => (await s.triggers.inspect(principal, workspace, trigger.id, current)).data;
    const state = () => s.scoutRepository.get("scout-" + trigger.id);
    const configure = () => s.scouts.configure(principal, workspace, trigger.id, { generation: q.generation,
      triggerVersion: trigger.version, expectedVersion: 0, policy: preview.policy }, current);
    expect(await inspect()).toMatchObject({ status: "active", scoutConfigured: false, scoutVersion: 0 });
    expect(state()).toBeNull();
    if (scenario !== "save") {
      if (scenario === "revoke before policy") await revoke();
      else vi.spyOn(s.scoutRepository, "commit").mockResolvedValueOnce("unavailable");
      await expect(configure()).rejects.toThrow();
    }
    await tick(); await noDispatch();
    const blocked = await inspect();
    expect(blocked).toMatchObject({ status: "blocked", reason: "AUTHORITY_UNAVAILABLE" });
    expect(state()).toBeNull();
    if (scenario !== "save") return;
    expect((await s.triggers.history(principal, workspace, trigger.id, current)).data).toMatchObject([
      { status: "blocked", executionId: null }
    ]);
    await configure();
    expect(state()?.versions).toMatchObject([{ ...preview.policy, target: preview.target, triggerVersion: trigger.version }]);
    expect(state()?.destinations).toBeUndefined();
    await tick(); await noDispatch();
    expect(await inspect()).toMatchObject({ status: "blocked", scoutConfigured: true, scoutVersion: 1 });
    await s.triggers.change(principal, workspace, trigger.id, "resume", blocked.revision, q.generation, current);
    await tick();
    expect((await inspect()).status).toBe("active");
    expect(await f.rows()).toHaveLength(1);
    expect(f.enqueue).toHaveBeenCalledTimes(1);
    expect(metrics).toHaveBeenCalledTimes(1);
    expect(logs).not.toHaveBeenCalled();
    expect(f.configuration).not.toHaveBeenCalled();
    expect(state()?.readings).toHaveLength(1);
  });

const latencySkill = { id: "investigate-lambda-latency", version: 3 };
it.each([
  { label: "wrong metrics version", fields: { requiredTools: [{ ...lambdaScoutTool, version: 1 }] } },
  { label: "missing required tool", fields: { requiredTools: [lambdaScoutTool, logs] } },
  { label: "undeclared pinned tool", fields: { requiredTools: [] } },
  { label: "unselected pinned tool", fields: { requiredTools: [], optionalTools: [lambdaScoutTool] } },
  { label: "selected tool absent from the pin", fields: { optionalTools: [logs] }, tool: logs },
  { label: "selected skill absent from the pin", fields: { optionalSkills: [latencySkill] }, skill: latencySkill },
  { label: "incompatible archetype and graph", fields: { archetype: { id: "investigator", version: 2 } } }
])("rejects a Scout template with $label", async ({ fields, tool, skill }) => {
  const base = await fixture({ investigation: incident });
  const original = await definition(base.state.management, { id: "lambda-scout", version: 1 });
  const changed = { ...original, ...fields, version: 2 };
  const { f, m, q, before, effects } = await scoutFixture(new TemplateRegistry([changed, original], v => TemplateVersionDto.parse(v)));
  expect((await m.validateTemplate(f.principal, workspace, q)).data.scout?.graph).toEqual(lambdaScoutGraph);
  await expect(m.validateTemplate(f.principal, workspace, { ...q, template: { ...q.template, version: 2 },
    optionalTools: tool ? [tool] : [], optionalSkills: skill ? [skill] : [] })).rejects.toThrow();
  expect(await effects()).toEqual(before);
  expect(f.enqueue).not.toHaveBeenCalled();
});

it("rejects Scout validation if consent is revoked after the trigger authority pins the profile", async () => {
  const { f, m, q, consent, before, effects } = await scoutFixture();
  const prepare = TriggerAuthority.prototype.prepare;
  const pin = vi.spyOn(TriggerAuthority.prototype, "prepare").mockImplementationOnce(async function (this: TriggerAuthority, ...args) {
    const result = await prepare.apply(this, args);
    await f.s.connectorGovernance.revoke(f.issuer, workspace, f.connectorId, q.inputs.binding!.consentIds[0]!, consent.data.revision, current);
    return result;
  });
  onTestFinished(() => pin.mockRestore());
  await expect(m.validateTemplate(f.principal, workspace, q)).rejects.toThrow();
  expect(pin).toHaveBeenCalledTimes(1);
  const after = await effects();
  expect(after.triggers).toEqual(before.triggers);
  expect(after.executions).toEqual(before.executions);
  expect(after.grants.map(g => g.id)).toEqual(before.grants.map(g => g.id));
  expect(after.grants.find(g => g.id === q.inputs.binding!.consentIds[0])?.revokedAt).toEqual(expect.any(Number));
  expect(f.enqueue).not.toHaveBeenCalled();
});
