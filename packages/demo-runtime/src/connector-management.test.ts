import { describe, expect, it, vi } from "vitest";
import { createDemoRuntime, demoOrganisation } from "./index";
import { GroupChangeInput, GroupMemberDto, MigrationPlanDto, ResourceLibraryDto } from "@agentcontext/contracts";
import { groupLimits, memberKey, validGroupMembership, type GroupMember } from "@agentcontext/domain";

const admin = { principalId: "user-olivia", organisationId: demoOrganisation.id, requestId: "migration-test" };
const member = { ...admin, principalId: "user-alex" };
const current = () => true, session = "review-session";
async function fixture() {
  const hasher = { hash: async (s: string) => s, verify: async (s: string, h: string) => s === h };
  const runtime = await createDemoRuntime({ clock: { now: () => new Date("2026-01-15T12:00:00Z") }, hasher,
    tokens: { ...hasher, issue: async () => { throw new Error("unused"); } } });
  const s = runtime.state;
  const ws = (await s.workspaces.create(admin,{ name: "Repository migration", type: "knowledge", description: "", connectorAccessMode: "managed" })).id;
  const share = async (provider: "github" | "confluence") => {
    const c = await s.sources.createOrganisationConnector(admin,{ provider, name: "Team " + provider, configuration: { accountLabel: "demo" } });
    const resource = c.resources.find(r => r.kind === "repository" || r.kind === "page-tree")!;
    const grant = await s.sources.saveOrganisationShare(admin,c.id,{ workspaceId: ws, status: "active", expectedRevision: null, resourceIds: [resource.id] });
    return { c, resource, grant };
  };
  const library = async () => ResourceLibraryDto.parse((await s.resourceGroups.library(admin,ws,current)).data);
  const assess = async (to: "managed" | "independent") => MigrationPlanDto.parse((await s.migrations.assess(admin,ws,
    { to, generation: s.simulationGeneration, groupAction: "map" },session,current)).data);
  const confirm = (plan: Awaited<ReturnType<typeof assess>>) => s.migrations.decide(admin,ws,plan.id,
    { generation: plan.generation, expectedRevision: plan.revision, decision: "confirm" },session,current);
  return { runtime, s, ws, share, library, assess, confirm };
}
describe("connector management", () => {
  it("retires group changes, migration confirmations and their receipts on scenario reset", async () => {
    const {runtime,s,ws,library,assess,confirm} = await fixture();
    const {generation} = await library();
    const group = await s.resourceGroups.change(admin,ws,{operation:"create",generation,name:"Generation-local group",description:"",members:[]},current);
    const plan = await assess("independent");
    const receipt = await confirm(plan);
    expect(receipt.data.status).toBe("completed");
    await runtime.reset();
    expect(group.current()).toBe(false);
    expect(receipt.current()).toBe(false);
    const fresh = runtime.state;
    const recreated = await fresh.workspaces.create(admin,{name:"Repository migration",type:"knowledge",description:"",connectorAccessMode:"managed"});
    expect(recreated.id).toBe(ws);
    expect((await fresh.resourceGroups.library(admin,ws,current)).data.groups).toEqual([]);
    await expect(fresh.migrations.inspect(admin,ws,plan.id,session,current)).rejects.toThrow();
    await expect(fresh.migrations.decide(admin,ws,plan.id,{generation,expectedRevision:plan.revision,decision:"confirm"},session,current)).rejects.toThrow();
    await expect(fresh.resourceGroups.change(admin,ws,{operation:"archive",generation,groupId:group.data.groups[0]!.id,expectedRevision:1},current)).rejects.toThrow();
    expect((await fresh.identity.workspaces.findById(ws))!.connectorAccessMode).toBe("managed");
    expect((await fresh.identity.audit.listByOrganisation(admin.organisationId)).filter(e=>e.action === "connector-migration:commit")).toHaveLength(0);
  });

  it("validates exact region, provider, tree and bounded distinct membership", () => {
    const m = { provider: "aws", kind: "lambda-function", region: "us-east-1", connectorId: "c", providerResourceId: "arn:aws:lambda:us-east-1:000000000000:function:checkout" };
    expect(GroupMemberDto.safeParse(m).success).toBe(true);
    for (const wrong of [{ region: "us-west-2" }, { kind: "repository" }, { providerResourceId: "checkout" }, { credential: "hidden" }])
      expect(GroupMemberDto.safeParse({ ...m,...wrong }).success).toBe(false);
    expect(GroupMemberDto.safeParse({ ...m, provider: "confluence", kind: "page", region: null, providerResourceId: "tree:page-1" }).success).toBe(false);
    expect(GroupChangeInput.safeParse({ operation: "create", generation: 1, name: "g", description: "", members: [m,m] }).success).toBe(false);
  });
  it("distinguishes same-name functions across regions and same upstream IDs across providers and kinds", () => {
    const east: GroupMember = { connectorId: "aws", provider: "aws", kind: "lambda-function", region: "us-east-1",
      providerResourceId: "arn:aws:lambda:us-east-1:000000000000:function:checkout" };
    const west: GroupMember = { ...east, region: "us-west-2", providerResourceId: east.providerResourceId.replace("us-east-1","us-west-2") };
    const space: GroupMember = { connectorId: "installation", provider: "confluence", kind: "space", region: null, providerResourceId: "checkout" };
    const members: GroupMember[] = [east, west, space, { ...space, kind: "page" }, { ...space, provider: "jira", kind: "project" }];
    expect(members.every(m => m.providerResourceId.split(":").at(-1) === "checkout")).toBe(true);
    expect(validGroupMembership(members)).toBe(true);
    expect(new Set(members.map(memberKey)).size).toBe(members.length);
  });
  it("keeps matching repository names and upstream IDs distinct on separate connectors through mapping", async () => {
    const { s, ws, share, library, assess, confirm } = await fixture();
    await share("github"); await share("github");
    const { choices, generation } = await library();
    const [first, second] = choices;
    expect(second).toMatchObject({ name: first!.name, member: { providerResourceId: first!.member.providerResourceId } });
    expect(first!.member.connectorId).not.toBe(second!.member.connectorId);
    const create = { operation: "create" as const, generation, name: "Repositories", description: "", members: [first!.member, first!.member] };
    await expect(s.resourceGroups.change(admin,ws,create,current)).rejects.toThrow();
    expect(s.groupRepository.list(ws)).toEqual([]);
    const group = (await s.resourceGroups.change(admin,ws,{ ...create, members: [first!.member] },current)).data.groups[0]!;
    const edit = { operation: "edit" as const, generation, groupId: group.id, expectedRevision: 1, name: group.name, description: "",
      add: [second!.member, second!.member], remove: [], discardUnavailable: false };
    await expect(s.resourceGroups.change(admin,ws,edit,current)).rejects.toThrow();
    await expect(s.resourceGroups.change(admin,ws,{ ...edit, add: [first!.member] },current)).rejects.toThrow();
    expect(s.groupRepository.list(ws)[0]).toMatchObject({ revision: 1, members: [first!.member] });
    await s.resourceGroups.change(admin,ws,{ ...edit, add: [second!.member] },current);
    const plan = await assess("independent");
    const destinations = plan.mappings.map(m => m.destination);
    expect(new Set(destinations.map(memberKey)).size).toBe(2);
    expect(plan.groups[0]).toMatchObject({ eligibleMembers: 2, mergedMembers: 0, mappedDestinations: destinations });
    await confirm(plan);
    expect(s.groupRepository.list(ws)[0]).toMatchObject({ revision: 3, members: destinations });
  });
  it("rejects invalid direct saves and activation batches before writing any group", async () => {
    const { s, ws, share, library } = await fixture();
    await share("github");
    const { choices, generation } = await library(), exact = choices[0]!.member;
    for (const name of ["First", "Second"]) await s.resourceGroups.change(admin,ws,
      { operation: "create", generation, name, description: "", members: [exact] },current);
    const repo = s.groupRepository, before = repo.list(ws), [a,b] = before;
    const event = s.audit.createEvent({ ...admin, actorId: admin.principalId, workspaceId: ws, resourceId: ws, resourceType: "workspace",
      action: "resource-group:edit", outcome: "success", metadata: {} });
    const next = { ...b!, revision: 2 };
    for (const invalid of [
      { ...next, members: [exact, exact] }, { ...next, members: [{ ...exact, providerResourceId: "https://unavailable" }] },
      { ...next, members: Array.from({length:groupLimits.members + 1}, (_,i) => ({ ...exact, connectorId: String(i) })) },
      { ...next, workspaceId: "other" }, { ...next, organisationId: "other" }, { ...next, revision: 3 },
      { ...next, id: "forged-create", revision: 1, workspaceId: "other" }
    ]) {
      expect(repo.canReplace(invalid,event)).toBe(false);
      expect(await repo.save(invalid,event,current)).toBe(false);
      const register = vi.fn();
      expect(() => repo.activate([{ ...a!, revision: 2 }, invalid],event,register)).toThrow();
      expect(register).not.toHaveBeenCalled();
    }
    expect(repo.canActivate([next,next],event)).toBe(false);
    expect(repo.canActivate([{ ...next, id: "missing", revision: 1 }],event)).toBe(false);
    expect(repo.list(ws)).toEqual(before);
    expect((await s.identity.audit.listByOrganisation(admin.organisationId)).some(e => e.id === event.id)).toBe(false);
  });
  it("keeps the newer group revision when confirmation follows an ordinary edit", async () => {
    const { s, ws, share, library, assess, confirm } = await fixture();
    await share("github");
    const { choices, generation } = await library();
    const group = (await s.resourceGroups.change(admin,ws,{ operation:"create",generation,name:"Reviewed",description:"",
      members:[choices[0]!.member] },current)).data.groups[0]!;
    const plan = await assess("independent"), bindings = s.identity.migrationInventory(ws);
    await s.resourceGroups.change(admin,ws,{ operation:"edit",generation,groupId:group.id,expectedRevision:1,name:"Revised",
      description:"",add:[],remove:[],discardUnavailable:false },current);
    await expect(confirm(plan)).rejects.toThrow();
    expect((await s.migrations.inspect(admin,ws,plan.id,session,current)).data).toMatchObject({ status:"blocked",blockers:["STALE_REVIEW"],groups:[] });
    expect(s.groupRepository.list(ws)[0]).toMatchObject({ revision:2,name:"Revised",members:[choices[0]!.member] });
    expect((await s.identity.workspaces.findById(ws))!.connectorAccessMode).toBe("managed");
    expect(s.identity.migrationInventory(ws)).toEqual(bindings);
    const events = (await s.identity.audit.listByOrganisation(admin.organisationId)).filter(e => e.metadata.correlationId === plan.id);
    expect(events.map(e => e.action).sort()).toEqual(["connector-migration:assess","connector-migration:reject"]);
  });
  it("rolls back staged bindings and the receipt when group activation rejects duplicate exact members", async () => {
    const { s, ws, share, library, assess, confirm } = await fixture();
    await share("github");
    const { choices, generation } = await library();
    await s.resourceGroups.change(admin,ws,{ operation:"create",generation,name:"Reviewed",description:"",members:[choices[0]!.member] },current);
    const plan = await assess("independent"), bindings = s.identity.migrationInventory(ws), groups = s.groupRepository.list(ws);
    const activate = s.groupRepository.activate.bind(s.groupRepository);
    vi.spyOn(s.groupRepository,"activate").mockImplementationOnce((replacements,scope,register) => {
      expect(s.identity.migrationInventory(ws)).not.toEqual(bindings);
      const next = replacements[0]!;
      activate([{ ...next, members:[...next.members,...next.members] }],scope,register);
    });
    await expect(confirm(plan)).rejects.toThrow("Invalid migration group replacement");
    expect(s.identity.migrationInventory(ws)).toEqual(bindings);
    expect((await s.identity.workspaces.findById(ws))!.connectorAccessMode).toBe("managed");
    expect(s.groupRepository.list(ws)).toEqual(groups);
    expect((await s.migrations.inspect(admin,ws,plan.id,session,current)).data).toEqual(plan);
    const commits = async () => (await s.identity.audit.listByOrganisation(admin.organisationId)).filter(e => e.action === "connector-migration:commit");
    expect(await commits()).toEqual([]);
    expect((await confirm(plan)).data.status).toBe("completed");
    expect(await commits()).toHaveLength(1);
  });
  it("filters revoked members and keeps cross-connector changes revisioned and independent of grants", async () => {
    const { s, ws, share, library } = await fixture();
    const git = await share("github"); await share("confluence");
    const { choices, generation } = await library();
    const create = { operation: "create" as const, name: "Team", description: "", members: choices.map(r => r.member), generation };
    const group = (await s.resourceGroups.change(admin,ws,create,current)).data.groups[0]!;
    expect(group.members.map(r => r.member.kind).sort()).toEqual(["page-tree","repository"]);
    await s.workspaces.addMember(admin,ws,"alex@example.test","viewer");
    expect((await s.resourceGroups.library(member,ws,current)).data.canManage).toBe(false);
    await expect(s.resourceGroups.change(member,ws,create,current)).rejects.toThrow();
    const held = await s.resourceGroups.library(member,ws,current);
    await s.sources.saveOrganisationShare(admin,git.c.id,{ workspaceId: ws, status: "revoked", expectedRevision: 1, resourceIds: [git.resource.id] });
    expect(held.current()).toBe(false);
    const filtered = (await s.resourceGroups.library(member,ws,current)).data;
    expect(filtered.groups[0]!.members).toHaveLength(1);
    expect(JSON.stringify(filtered)).not.toContain(git.resource.providerResourceId);
    const edit = { operation: "edit" as const, generation, groupId: group.id, expectedRevision: 1, name: "Updated", description: "Changed", remove: [filtered.groups[0]!.members[0]!.member], add: [], discardUnavailable: true };
    expect((await s.resourceGroups.change(admin,ws,edit,current)).data.groups[0]).toMatchObject({ revision: 2, members: [] });
    await expect(s.resourceGroups.change(admin,ws,edit,current)).rejects.toThrow();
    expect((await s.resourceGroups.change(admin,ws,{ operation: "archive", groupId: group.id, generation, expectedRevision: 2 },current)).data.groups[0]!.status).toBe("archived");
    expect(await s.identity.grants.listByWorkspace(ws)).toHaveLength(0);
  });
  it("atomically migrates one source and group both ways, preserves evidence and attributes one commit per review", async () => {
    const { s, ws, share, library, assess, confirm } = await fixture();
    const { c, resource } = await share("github"), lib = await library();
    const original = await s.sources.createSource(admin,ws,{ name: "Checkout", type: "git", connectorId: c.id,
      configuration: { repository: resource.providerResourceId, branch: "main", directory: "", filePaths: ["README.md"], extensions: [] } });
    await s.resourceGroups.change(admin,ws,{ operation: "create",generation: lib.generation, name: "Group", description: "", members: [lib.choices[0]!.member] },current);
    const sync = await s.sources.syncSource(admin,ws,original.id);
    const snapshot = await s.identity.sources.listSnapshots(ws,original.id);
    expect(snapshot).toHaveLength(1);
    expect((await assess("independent")).blockers).toContain("ACTIVE_WORK");
    await s.ingestion.cancel(admin,ws,sync.job!.id);
    const plan = await assess("independent");
    expect(plan).toMatchObject({ status: "ready", sources: ["Checkout"], mappings: [{ source: { connectorId: c.id, providerResourceId: resource.providerResourceId } }] });
    await expect(s.migrations.inspect(admin,ws,plan.id,"another-session",current)).rejects.toThrow();
    const results = await Promise.allSettled([confirm(plan),confirm(plan)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const recovered = (await s.migrations.inspect(admin,ws,plan.id,session,current)).data;
    expect(recovered).toMatchObject({ status: "completed", revision: 2, mappings: [] }); expect(recovered.auditId).toBeTruthy();
    const migrated = await s.sources.getSource(admin,ws,original.id);
    expect(migrated.connectorId).toBe(plan.mappings[0]!.destination.connectorId);
    expect(migrated).toMatchObject({ configuration: original.configuration, currentSnapshotIds: [], syncStatus: "not-synced" });
    expect(await s.identity.sources.listSnapshots(ws,original.id)).toEqual(snapshot);
    expect(await s.sources.listSnapshots(admin,ws,original.id)).toHaveLength(0);
    expect((await library()).groups[0]).toMatchObject({ revision: 2, members: [{member: {connectorId: migrated.connectorId}}] });
    const reverse = await assess("managed"); expect(reverse.status).toBe("ready");
    await confirm(reverse);
    expect((await s.sources.getSource(admin,ws,original.id)).connectorId).toBe(reverse.mappings[0]!.destination.connectorId);
    expect(await s.identity.sources.findConnector(ws,migrated.connectorId!)).toBeNull();
    expect(await s.identity.sources.listSnapshots(ws,original.id)).toEqual(snapshot);
    expect((await library()).groups[0]!.revision).toBe(3);
    expect(await s.executionRepository.listByWorkspace(ws)).toHaveLength(0);
    const fresh = await s.sources.syncSource(admin,ws,original.id);
    expect(fresh.job).toBeTruthy();
    const snapshots = await s.identity.sources.listSnapshots(ws,original.id);
    expect(snapshots).toHaveLength(2);
    expect(snapshots).toEqual(expect.arrayContaining([...snapshot]));
    expect(await s.sources.listSnapshots(admin,ws,original.id)).toHaveLength(1);
  });
  it("preserves published provenance and withholds original citations after exact destination mapping", async () => {
    const { runtime, s, ws, assess, confirm } = await fixture();
    await s.workspaces.addMember(admin,ws,"alex@example.test","owner");
    const c = await s.sources.createOrganisationConnector(admin,{name:"Architecture",provider:"confluence",configuration:{accountLabel:"demo"}});
    const page = c.resources.find(r => r.providerResourceId === "page-checkout-architecture")!;
    await s.sources.saveOrganisationShare(admin,c.id,{workspaceId:ws,status:"active",resourceIds:[page.id],expectedRevision:null});
    const source = await s.sources.createSource(admin,ws,{name:"Checkout architecture",type:"confluence",connectorId:c.id,
      configuration:{space:null,pageUrl:null,pageId:page.providerResourceId,includeChildren:false}});
    const job = (await s.sources.syncSource(admin,ws,source.id)).job!;
    await runtime.runIngestion(ws,job.id,async () => admin);
    const session = await runtime.runRefinery(ws,async () => admin,(service,actor) => service.prepareCreate(actor,ws,
      {ingestionJobId:job.id,title:"Checkout architecture",objective:"Checkout design"}));
    const generated = await runtime.runRefinery(ws,async () => admin,(service,actor) => service.prepareGenerate(actor,ws,session.session.id,session.version));
    const reviewed = await s.refinery.review(admin,ws,generated.session.id,generated.version);
    const collection = await s.knowledge.createCollection(admin,ws,{name:"Architecture",description:"",tags:[],reviewIntervalDays:null});
    const doc = await s.refinery.convert(admin,ws,reviewed.session.id,{collectionId:collection.id,title:"Checkout architecture",slug:"checkout-architecture",
      description:"",tags:[],changeSummary:"Publish original architecture",expectedVersion:reviewed.version});
    const submission = await s.publication.submit(admin,ws,doc.id,doc.currentDraftRevisionId!);
    const approved = await s.publication.approve(member,ws,submission.id,submission.version);
    await s.publication.publish(admin,ws,approved.id,approved.version);
    const revisions = await s.identity.knowledge.listRevisions(ws,doc.id);
    const hits = await s.retrieval.search(admin,ws,{query:"checkout architecture",strategy:"lexical",topK:10});
    const hit = hits.find(r => r.documentId === doc.id)!;
    expect(hit).toBeDefined();
    const plan = await assess("independent");
    expect(plan.blockers).toEqual([]); await confirm(plan);
    expect(await s.identity.knowledge.listRevisions(ws,doc.id)).toEqual(revisions);
    expect(await s.retrieval.search(admin,ws,{query:"checkout architecture",strategy:"lexical",topK:10})).toEqual([]);
    await expect(s.retrieval.getCitation(admin,ws,doc.id,hit.revisionId,hit.chunkId)).rejects.toThrow();
  });
  it("rolls back already-applied knowledge writes and commits only after a clean retry", async () => {
    const { s, ws, share, assess, confirm, library } = await fixture();
    await share("github");
    const before = await library(), inventory = s.identity.migrationInventory(ws);
    const plan = await assess("independent");
    const activate = s.identity.activateKnowledgeMigration.bind(s.identity);
    vi.spyOn(s.identity,"activateKnowledgeMigration").mockImplementationOnce((...args) => {
      activate(...args); throw new Error("Injected activation fault");
    });
    await expect(confirm(plan)).rejects.toThrow("Injected activation fault");
    expect(s.identity.migrationInventory(ws)).toEqual(inventory);
    expect(await library()).toEqual(before);
    expect((await s.migrations.inspect(admin,ws,plan.id,session,current)).data.status).toBe("ready");
    expect((await s.identity.audit.listByOrganisation(admin.organisationId)).filter(e => e.action === "connector-migration:commit")).toHaveLength(0);
    expect((await confirm(plan)).data.status).toBe("completed");
  });
  it("rejects stale, expired-session and failed audit commits without activating bindings", async () => {
    const { s, ws, share, assess, confirm, library } = await fixture();
    const {c} = await share("github");
    const plan = await assess("independent");
    const original = s.audit.createEvent.bind(s.audit);
    const duplicate = (await s.identity.audit.listByOrganisation(admin.organisationId))[0]!.id;
    const auditFault = vi.spyOn(s.audit,"createEvent").mockImplementation(input => ({ ...original(input), id: duplicate }));
    await expect(confirm(plan)).rejects.toThrow(); auditFault.mockRestore();
    expect((await library()).choices[0]!.member.connectorId).toBe(c.id);
    await expect(s.migrations.decide(admin,ws,plan.id,{ generation: plan.generation, expectedRevision: 1, decision: "confirm" },session,() => false)).rejects.toThrow();
    await s.workspaces.addMember(admin,ws,"alex@example.test","viewer");
    await expect(confirm(plan)).rejects.toThrow();
    expect((await s.migrations.inspect(admin,ws,plan.id,session,current)).data).toMatchObject({ status: "blocked", mappings: [] });
    expect((await s.identity.audit.listByOrganisation(admin.organisationId)).filter(e => e.action === "connector-migration:commit")).toHaveLength(0);
  });
});
