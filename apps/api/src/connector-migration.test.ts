import { expect, it } from "vitest";
import { memberKey, type GroupMember, type MigrationPlan } from "@agentcontext/domain";
import { setupTrigger, current } from "./trigger-test-fixture";
import { fixture, latch, owner, workspace, investigator } from "./graph-test-fixture";
import { alex, privateDraft, proposal } from "./management-test-fixture";

it("maps Independent checkout onto the retained Managed member once", async () => {
  const f = await fixture({ normalEntry: true, investigation: { question: "What is the configuration of checkout?" } });
  await f.process();
  const s = f.state, generation = s.simulationGeneration;
  const admin = { ...owner, principalId: "user-olivia" };
  await s.workspaces.addMember(owner, workspace, "olivia@example.test", "owner");
  await s.workspaces.addMember({ ...owner, principalId: "user-maya" }, "workspace-checkout", "olivia@example.test", "editor");
  const library = async () => (await s.resourceGroups.library(admin, workspace, current)).data;
  const assess = async (to: MigrationPlan["to"], groupAction: MigrationPlan["groupAction"]) =>
    (await s.migrations.assess(admin, workspace, { generation, to, groupAction }, "round-trip", current)).data;
  const confirm = async (plan: MigrationPlan) => (await s.migrations.decide(admin, workspace, plan.id,
    { generation, expectedRevision: plan.revision, decision: "confirm" }, "round-trip", current)).data;
  const stored = () => s.groupRepository.list(workspace);
  const create = (name: string, members: GroupMember[]) => s.resourceGroups.change(admin, workspace,
    { operation: "create", generation, name, description: "", members }, current);
  const edit = (group: ReturnType<typeof stored>[number], add: GroupMember[], remove: GroupMember[] = [], description = group.description) =>
    s.resourceGroups.change(admin, workspace, { operation: "edit", generation, groupId: group.id, expectedRevision: group.revision,
      name: group.name, description, discardUnavailable: false, add, remove }, current);
  const active = async () => (await s.awsConnectors.discover(admin, workspace)).map(c => c.id);
  const mode = async () => (await s.identity.workspaces.findById(workspace))!.connectorAccessMode;
  const grants = () => s.identity.grants.listByWorkspace(workspace);
  const connectorGrants = async (id: string) => (await s.connectorGovernance.inspect(admin, workspace, id, current)).data.grants;
  const beforeGrants = await grants();
  const { choices } = await library();
  const managed = choices.find(r => r.member.providerResourceId.endsWith(":checkout"))!.member;
  const archive = choices.find(r => r.member.providerResourceId.endsWith(":archive"))!.member;
  expect(await active()).toEqual([managed.connectorId]);
  expect(await connectorGrants(managed.connectorId)).toEqual([]);
  await create("Checkout", [managed]);
  await create("Archive and checkout", [archive, managed]);
  expect((await library()).groups[0]!.members.map(r => r.member)).toEqual([managed]);
  const outbound = await assess("independent", "retain");
  expect(outbound.status).toBe("ready");
  expect(outbound.groups[0]).toMatchObject({ eligibleMembers: 1, mergedMembers: 0, mappedDestinations: [] });
  const first = await confirm(outbound);
  expect(first.status).toBe("completed");
  expect(await mode()).toBe("independent");
  expect(stored()[0]).toMatchObject({ revision: 1, members: [managed] });
  expect((await library()).groups[0]!.members).toEqual([]);
  const independent = (await library()).choices.find(r => r.member.providerResourceId === managed.providerResourceId)!.member;
  expect(independent.connectorId).not.toBe(managed.connectorId);
  expect(independent).toEqual({ ...managed, connectorId: independent.connectorId });
  expect(await active()).toEqual([independent.connectorId]);
  expect(await connectorGrants(independent.connectorId)).toEqual([]);
  for (const group of stored()) await edit(group, [independent]);
  expect(stored()[0]).toMatchObject({ revision: 2, members: [managed, independent] });
  expect((await library()).groups[0]!.members.map(r => r.member)).toEqual([independent]);
  const reverse = await assess("managed", "map");
  expect(reverse.status).toBe("ready");
  expect(reverse.groups.map(g => [g.eligibleMembers, g.mergedMembers, g.mappedDestinations])).toEqual([
    [1, 1, [managed]], [1, 1, [managed]]
  ]);
  expect(reverse.mappings).toContainEqual(expect.objectContaining({ source: independent, destination: managed }));
  expect(await active()).toEqual([independent.connectorId]);
  const receipt = await confirm(reverse);
  expect(receipt.status).toBe("completed");
  expect(await mode()).toBe("managed");
  expect(await active()).toEqual([managed.connectorId]);
  const configurations = s.awsRepository.list(admin.organisationId);
  expect(configurations.find(c => c.id === independent.connectorId)?.status).toBe("disabled");
  expect(configurations.find(c => c.id === managed.connectorId)?.shares.find(row => row.workspaceId === workspace)?.status).toBe("active");
  expect(await connectorGrants(managed.connectorId)).toEqual([]);
  expect(await grants()).toEqual(beforeGrants);
  const commits = (await s.identity.audit.listByOrganisation(admin.organisationId)).filter(e => e.action === "connector-migration:commit");
  expect(commits.map(e => [e.metadata.correlationId, e.id]).sort()).toEqual([[outbound.id, first.auditId], [reverse.id, receipt.auditId]].sort());
  const [checkout, mixed] = stored();
  expect(checkout!.members).toEqual(reverse.groups[0]!.mappedDestinations);
  expect(new Set(checkout!.members.map(memberKey)).size).toBe(checkout!.members.length);
  expect(checkout!.revision).toBe(3);
  expect(mixed).toMatchObject({ revision: 3, members: [archive, managed] });
  expect((await library()).groups[0]!.members.map(r => r.member)).toEqual([managed]);
  await edit(checkout!, [], [], "Reviewed after migration");
  expect(stored()[0]).toMatchObject({ revision: 4, description: "Reviewed after migration", members: [managed] });
  await edit(stored()[0]!, [archive], [managed]);
  expect(stored()[0]).toMatchObject({ revision: 5, members: [archive] });
});

it("executes the published exact scope after a Resource Group gains another eligible function", async () => {
  const investigation = {question:"What is the configuration of checkout?"};
  const f = await fixture({normalEntry:true,investigation});
  await f.process();
  const s = f.state, generation = s.simulationGeneration;
  const library = (await s.resourceGroups.library(owner,workspace,current)).data;
  const checkout = library.choices.find(r => r.member.providerResourceId.endsWith(":checkout"))!;
  const other = library.choices.find(r => r.member.providerResourceId.endsWith(":archive"))!;
  const group = (await s.resourceGroups.change(owner,workspace,{generation,operation:"create",name:"Incident review",description:"",
    members:[checkout.member]},current)).data.groups[0]!;
  const input = await proposal(f,"investigator");
  const configured = {...input,composition:{...input.composition,connectorBindings:input.composition.connectorBindings.map(b => ({
    ...b,resourceIds:group.members.map(row => row.member.providerResourceId)
  }))}};
  const profile = await s.management.publish(owner,workspace,configured);
  const original = s.compositionRepository.history(profile.id);
  const updated = (await s.resourceGroups.change(owner,workspace,{generation,operation:"edit",groupId:group.id,expectedRevision:1,name:group.name,
    description:"",add:[other.member],remove:[],discardUnavailable:false},current)).data.groups[0]!;
  expect(updated.members).toHaveLength(2);
  const run = await s.executionService.create(owner,workspace,{agentProfileId:profile.id,investigation});
  expect(run.compositionSnapshot.connectorBindings[0]!.resourceIds).toEqual([checkout.member.providerResourceId]);
  expect(await f.process()).toBe("processed");
  expect((await s.executionRepository.findById(run.id))?.status).toBe("succeeded");
  expect(s.compositionRepository.history(profile.id)).toEqual(original);
});
it("keeps the original mode while a running tool outcome is held", async () => {
  const entered = latch(), release = latch();
  const f = await fixture({normalEntry:true,investigation:{question:"What is the configuration of checkout?"},
    barrier:async stage => { if (stage === "after-tool-outcome") { entered.open(); await release.wait; } }});
  const admin = {...owner,principalId:"user-olivia"};
  await f.state.workspaces.addMember(owner,workspace,"olivia@example.test","owner");
  const work = f.process();
  try {
    await entered.wait;
    const plan = (await f.state.migrations.assess(admin,workspace,{to:"independent",groupAction:"retain",
      generation:f.state.simulationGeneration},"held-tool",current)).data;
    expect(plan.blockers).toContain("ACTIVE_WORK");
    await expect(f.state.migrations.decide(admin,workspace,plan.id,{decision:"confirm",generation:plan.generation,expectedRevision:plan.revision},
      "held-tool",current)).rejects.toThrow();
  } finally { release.open(); await work; }
  expect((await f.state.executionRepository.findById(f.record.id))!.compositionSnapshot).toEqual(f.record.compositionSnapshot);
});
it("keeps the original artifact, execution and private skills pinned while fresh work uses the migrated version", async () => {
  const investigation = { question: "Why has checkout duration increased?",
    incident: { start: "2025-12-31T23:10:00.000Z", end: "2025-12-31T23:25:00.000Z" },
    baseline: { start: "2025-12-31T22:10:00.000Z", end: "2025-12-31T22:25:00.000Z" } };
  const f = await fixture({ normalEntry: true, investigation });
  const s = f.state, admin = { ...owner, principalId:"user-olivia" };
  await s.workspaces.addMember(owner,workspace,"olivia@example.test","owner");
  await s.workspaces.addMember({...owner,principalId:"user-maya"},"workspace-checkout","olivia@example.test","editor");
  const generation = s.simulationGeneration;
  const assess = async (to: "managed" | "independent") => (await s.migrations.assess(admin,workspace,{to,generation,groupAction:"retain"},"native-session",current)).data;
  const commit = async (to: "managed" | "independent") => {
    const plan = await assess(to); expect(plan.blockers).toEqual([]);
    return s.migrations.decide(admin,workspace,plan.id,{expectedRevision:plan.revision,generation,decision:"confirm"},"native-session",current);
  };
  expect((await assess("independent")).blockers).toContain("ACTIVE_WORK");
  await f.process();
  const source = { kind:"lambda-investigation" as const, executionId:f.record.id };
  const artifact = (await s.artifacts.capture(owner,workspace,{source,generation,idempotencyKey:"before-migration"},current)).data;
  const immutable = s.artifactRepository.get(artifact.artifactId);
  const snapshot = (await s.executionRepository.findById(f.record.id))!.compositionSnapshot;
  const profile = await s.management.publish(alex,workspace,await proposal(f,"investigator"));
  const versionId = profile.currentVersionId!;
  const draft = await s.management.saveSkill(owner,workspace,privateDraft);
  const other = await s.management.saveSkill(alex,workspace,privateDraft);
  const reference = {id:draft.id,version:draft.version};
  for (const [actor,skill] of [[owner,draft],[alex,other]] as const) {
    await s.management.select(actor,workspace,profile.id,{expectedVersionId:versionId,expectedRevision:0,skill:{id:skill.id,version:skill.version}});
  }
  const selections = () => [owner,alex].map(actor => s.compositionRepository.selection(profile.id,actor.principalId));
  const before = selections();
  const authoring = (await s.management.authoring.start(owner,workspace,{profileId:profile.id,versionId,generation,base:null},current)).data;
  await commit("independent");
  expect(s.artifactRepository.get(artifact.artifactId)).toEqual(immutable);
  expect((await s.executionRepository.findById(f.record.id))!.compositionSnapshot).toEqual(snapshot);
  await expect(s.artifacts.exact(owner,workspace,artifact.artifactId,1,current)).rejects.toThrow();
  await expect(s.management.authoring.change(owner,workspace,authoring.id,{revision:authoring.revision,command:{kind:"publish"}},current)).rejects.toThrow();
  expect(selections()).toEqual(before);
  expect(await s.compositionRepository.findSkill(reference)).toMatchObject({id:draft.id,version:draft.version});
  const replacement = await s.executionService.create(owner,workspace,{agentProfileId:profile.id,investigation});
  expect(replacement.compositionSnapshot.agentProfileVersionId).not.toBe(versionId);
  expect(replacement.compositionSnapshot.skills).toContainEqual(reference);
  expect(await f.process()).toBe("processed");
  await expect(s.executionService.getResult(owner,workspace,replacement.id)).resolves.toBeDefined();
  await commit("managed");
  expect(s.artifactRepository.get(artifact.artifactId)).toEqual(immutable);
});

it("fences a running schedule, versions exact AWS bindings once, and preserves personal selection and consent history", async () => {
  const f = await setupTrigger();
  const { s, issuer, principal, created, input } = f;
  await s.workspaces.changeMemberRole(owner,workspace,(await s.identity.memberships.findByWorkspaceAndUser(workspace,issuer.principalId))!.id,"owner");
  const maya = { ...owner, principalId: "user-maya" };
  await s.workspaces.addMember(maya,"workspace-checkout","olivia@example.test","editor");
  const assess = async (to: "managed" | "independent") => (await s.migrations.assess(issuer,workspace,{ to,
    groupAction: "map", generation: s.simulationGeneration },"test",current)).data;
  const decide = (id: string) => s.migrations.decide(issuer,workspace,id,{ decision:"confirm", expectedRevision:1, generation:s.simulationGeneration },"test",current);
  const before = s.compositionRepository.history(investigator), selection = s.compositionRepository.selection(investigator,principal.principalId);
  const grants = (await s.connectorGovernance.inspect(issuer,workspace,f.connectorId,current)).data.grants;
  expect(grants.length).toBeGreaterThan(0);
  expect((await assess("independent")).blockers).toContain("MANAGEMENT_AUTHORITY");
  await expect(s.workspaces.update(owner,workspace,{ name:"Platform", description:"",connectorAccessMode:"independent" })).rejects.toThrow();
  await s.triggers.change(principal,workspace,created.id,"pause",created.revision,created.generation,current);
  const plan = await assess("independent");
  expect(plan.blockers).toEqual([]); expect(plan.status).toBe("ready");
  const mapped = plan.mappings.find(m => m.source.providerResourceId.endsWith(":checkout"))!;
  expect(mapped.destination.providerResourceId).toBe(mapped.source.providerResourceId);
  expect(await s.awsConnectors.discover(issuer,workspace)).not.toContainEqual(expect.objectContaining({ id: mapped.destination.connectorId }));
  await decide(plan.id);
  const history = s.compositionRepository.history(investigator);
  expect(history.slice(1)).toEqual(before);
  expect(history[0]).toMatchObject({ version: before[0]!.version+1, connectorBindings: [{ ...before[0]!.connectorBindings[0], mode: "independent",
    connectorId: mapped.destination.connectorId }] });
  expect(s.compositionRepository.selection(investigator,principal.principalId)).toEqual(selection);
  const destination = (await s.connectorGovernance.inspect(issuer,workspace,mapped.destination.connectorId,current)).data;
  expect(destination.grants).toEqual([]);
  expect((await s.awsConnectors.discover(issuer,workspace)).map(c => c.id)).toEqual([mapped.destination.connectorId]);
  const paused = (await s.triggers.list(principal,workspace,current)).data[0]!;
  expect(paused.status).toBe("paused");
  await expect(s.triggers.change(principal,workspace,created.id,"resume",paused.revision,created.generation,current)).rejects.toThrow();
  f.advance(900000); await s.triggers.tick();
  expect(f.enqueue).toHaveBeenCalledTimes(0); expect(f.configuration).toHaveBeenCalledTimes(0); expect(await f.rows()).toHaveLength(0);
  expect((await assess("managed")).blockers).toContain("DESTINATION_UNAVAILABLE");
  expect(input.consentIds).toHaveLength(grants.length);
});
