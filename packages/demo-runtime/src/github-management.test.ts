import { expect, it, vi } from "vitest";
import type { AuditEvent, Connector, ConnectorResource, ConnectorWorkspaceShare, Workspace } from "@agentcontext/domain";
import type { GitHubManagementCommand, GitHubManagedStatus } from "@agentcontext/contracts";
import { BrowserDemoPasswordHasher, BrowserDemoTokenProvider, createDemoRuntime, demoOrganisation } from "./index";

const actor = (name: string) => ({ principalId: "user-" + name, organisationId: demoOrganisation.id, requestId: "github-management-test" });
const pin = ({ setupRevision, accessRevision }: GitHubManagedStatus) => ({ setupRevision, accessRevision });
const options = (clock: { now(): Date }) => ({ clock, hasher: new BrowserDemoPasswordHasher(), tokens: new BrowserDemoTokenProvider() });

it("uses the same Managed connector for an exact repository investigation and Knowledge acquisition", async () => {
  const runtime = await createDemoRuntime(options({ now: () => new Date("2026-01-02T00:00:00Z") }));
  const { githubManagement, sources, management, executionService, executionWorker } = runtime.state;
  const github = githubManagement(actor("olivia"), "fixture-session");
  const platform = "workspace-platform", engineering = "workspace-engineering";
  const daniel = actor("daniel"), maya = actor("maya");
  const setup = await github.create({}, { authentication: "github-installation", operationId: "approved-test-app" });
  await github.operate({}, setup.id, { operation: "admit-app", ...pin(setup) });
  expect(await github.operate({}, setup.id, { operation: "admit-app", ...pin(setup) })).toMatchObject({ setup: { progress: "awaiting_callback" } });
  let current = await github.inspect({}, setup.id);
  const callback = await github.operate({}, setup.id, { operation: "begin-installation", ...pin(current) });
  if (callback.kind !== "fixture-installation") throw new Error("Missing synthetic App installation");
  await github.operate({}, setup.id, { operation: "complete-installation", state: callback.state, installationId: callback.installationId });
  current = await github.inspect({}, setup.id);
  await github.operate({}, setup.id, { operation: "select", ...pin(current), repositoryIds: [60, 61] });
  current = await github.inspect({}, setup.id);
  await github.operate({}, setup.id, { operation: "verify", ...pin(current) });
  expect(await sources.listGitHubRepositories(daniel, platform)).toEqual([]);
  current = await github.inspect({}, setup.id);
  await github.operate({}, setup.id, { operation: "enroll", ...pin(current), workspaceId: platform, repositoryIds: [60] });
  expect(await github.inspect({}, setup.id)).toMatchObject({ verifiedRepositoryIds: [60, 61], sharesComplete: true,
    shares: [{ workspaceId: platform, status: "active", kind: "managed-share", revision: 1, shareRevision: 1, usable: false }] });
  expect(await sources.listGitHubRepositories(daniel, platform)).toEqual([]);
  await github.operate({}, setup.id, { operation: "activate", ...pin(current), workspaceId: platform });
  await github.operate({}, setup.id, { operation: "enroll", ...pin(current), workspaceId: engineering, repositoryIds: [60] });
  expect(await sources.listGitHubRepositories(daniel, "workspace-cloud")).toEqual([]);
  expect(await sources.listGitHubRepositories(daniel, platform)).toEqual([
    expect.objectContaining({ id: setup.id, resources: [expect.objectContaining({ providerResourceId: "60", capabilities: ["read"] })] })
  ]);
  const template = { id: "github-repository-investigation", version: 1 };
  const { data: { generation } } = await management.templates(daniel, platform);
  const fromTemplate = { template, generation, inputs: { name: "R01 investigation", connectorId: setup.id, repositoryIds: ["60"] },
    optionalTools: [], optionalSkills: [] };
  await expect(management.validateTemplate(daniel, platform, { ...fromTemplate, inputs: { ...fromTemplate.inputs, repositoryIds: ["61"] } })).rejects.toThrow();
  const { data: validation } = await management.validateTemplate(daniel, platform, fromTemplate);
  expect(validation.readiness).toMatchObject({ runtimeAvailable: true, connectorReady: true, issues: [] });
  const profile = await management.publish(daniel, platform, { fromTemplate, profileId: null, expectedVersionId: null, expectedRevision: 0 });
  const agentProfileId = profile.id;
  const input = { agentProfileId, repositoryQuestion: { question: "Inspect the README." }, idempotencyKey: "github-repository-test" };
  const run = await executionService.create(daniel, platform, input);
  await executionWorker.processNext();
  expect(await executionService.get(daniel, platform, run.id)).toMatchObject({ status: "succeeded" });
  expect(await executionService.getResult(daniel, platform, run.id, "repositoryQuestion")).toMatchObject({
    kind: "github-repository-investigation", synthetic: true, repositoryId: 60, path: "docs/README.md"
  });
  const approvalPolicy = { status: "active" as const, name: "Review synthetic GitHub reads", effect: "approval-required" as const,
    agentProfileId, expiresAt: null, scope: { kind: "any" as const }, subject: { kind: "members" as const },
    tool: { kind: "exact" as const, id: "github.repository.get", version: 1 } };
  const saved = await runtime.state.toolPolicies.save(daniel, platform, approvalPolicy, () => true);
  const blocked = await executionService.create(daniel, platform, { ...input, idempotencyKey: "github-approval-test" });
  await executionWorker.processNext();
  expect(await executionService.get(daniel, platform, blocked.id)).toMatchObject({ status: "failed" });
  await expect(executionService.getResult(daniel, platform, blocked.id, "repositoryQuestion")).rejects.toThrow();
  await runtime.state.toolPolicies.save(daniel, platform, { ...approvalPolicy, status: "disabled" }, () => true,
    { id: saved.data.id, expectedRevision: saved.data.revision });
  const knowledgeSource = { name: "R01 documentation", type: "git" as const, connectorId: setup.id,
    configuration: { repository: "60", branch: "main", directory: "docs", filePaths: ["docs/README.md"], extensions: ["md"] } };
  const preview = await sources.previewSource(maya, engineering, knowledgeSource);
  expect(preview.items).toEqual([expect.objectContaining({ title: "docs/README.md",
    metadata: expect.objectContaining({ resourceId: setup.id, providerResourceId: "60" }) })]);
  const source = await sources.createSource(maya, engineering, knowledgeSource);
  const sync = await sources.syncSource(maya, engineering, source.id);
  if (!sync.job) throw new Error("Expected an ingestion job");
  await runtime.runIngestion(engineering, sync.job.id, async () => maya);
  const refinement = await runtime.runRefinery(engineering, async () => maya, (service, user) =>
    service.prepareCreate(user, engineering, { ingestionJobId: sync.job!.id, title: "Fixture architecture", objective: "Checkout architecture" }));
  const generated = await runtime.runRefinery(engineering, async () => maya, (service, user) =>
    service.prepareGenerate(user, engineering, refinement.session.id, refinement.version));
  const reviewed = await runtime.state.refinery.review(maya, engineering, generated.session.id, generated.version);
  const collection = await runtime.state.knowledge.createCollection(maya, engineering,
    { name: "Repository 60", description: "", tags: [], reviewIntervalDays: null });
  const document = await runtime.state.refinery.convert(maya, engineering, reviewed.session.id, {
    collectionId: collection.id, title: "Checkout repository architecture", slug: "checkout-repository-architecture",
    description: "Derived from the fixture README", tags: [], changeSummary: "Refined GitHub snapshot", expectedVersion: reviewed.version
  });
  const sam = actor("sam");
  for (const [resourceType, resourceId] of [["knowledge-document", document.id], ["knowledge-collection", collection.id],
    ["knowledge-source", source.id]] as const) {
    await runtime.state.resourceGrants.add(maya, engineering, {
      resourceType, resourceId, subjectType: "user", subjectId: sam.principalId, actions: ["knowledge:publish"], effect: "allow", expiresAt: null
    });
  }
  const review = await runtime.state.publication.submit(maya, engineering, document.id, document.currentDraftRevisionId!);
  const approved = await runtime.state.publication.approve(sam, engineering, review.id, review.version);
  await runtime.state.publication.publish(sam, engineering, approved.id, approved.version);
  const found = await runtime.state.retrieval.search(maya, engineering, { query: "checkout architecture", strategy: "lexical", topK: 10 });
  const observed = found.find(item => item.documentId === document.id);
  if (!observed) throw new Error("Expected a published GitHub citation");
  await expect(runtime.state.retrieval.getCitation(maya, engineering, document.id, observed.revisionId, observed.chunkId)).resolves.toEqual(observed.citation);
  await github.operate({}, setup.id, { operation: "restrict", workspaceId: platform, expectedRevision: 1, repositoryIds: [] });
  expect(await sources.listGitHubRepositories(daniel, platform)).toEqual([]);
  expect(await github.inspect({}, setup.id)).toMatchObject({ shares: expect.arrayContaining([
    expect.objectContaining({ workspaceId: platform, status: "revoked", repositoryIds: [], usable: false, revision: 2, shareRevision: 2 })
  ]) });
  await expect(executionService.create(daniel, platform, { ...input, idempotencyKey: "withdrawn-repository-test" })).rejects.toThrow();
  await expect(executionService.getResult(daniel, platform, run.id, "repositoryQuestion")).rejects.toThrow();
  expect((await sources.previewSource(maya, engineering, knowledgeSource)).items.length).toBeGreaterThan(0);
  const latest = await github.inspect({}, setup.id);
  const withdrawal = { operation: "revoke" as const, ...pin(latest), workspaceId: engineering, credentialRevision: latest.credentialRevision! };
  await github.operate({}, setup.id, withdrawal);
  await github.operate({}, setup.id, withdrawal);
  await expect(sources.syncSource(maya, engineering, source.id)).rejects.toThrow();
  await expect(runtime.state.retrieval.getCitation(maya, engineering, document.id, observed.revisionId, observed.chunkId)).rejects.toThrow();
  expect(await runtime.state.identity.knowledge.findDocument(engineering, document.id)).toMatchObject({ id: document.id });
  const disabled = await github.inspect({}, setup.id);
  const lifecycle = { ...pin(disabled), workspaceId: engineering, credentialRevision: disabled.credentialRevision! };
  await expect(github.operate({}, setup.id, { operation: "release", ...lifecycle })).rejects.toThrow();
  await github.operate({}, setup.id, { operation: "cleanup", ...lifecycle });
  await github.operate({}, setup.id, { operation: "release", ...lifecycle });
  const command = { operation: "prepare-replacement" as const, ...pin(disabled), operationId: "replace-app", expiresAt: null };
  const replacement = await github.operate({}, setup.id, command);
  expect(replacement).toMatchObject({ kind: "status", setup: { replacesId: setup.id, progress: "awaiting_material" } });
  expect(await github.operate({}, setup.id, command)).toEqual(replacement);
  expect(await sources.listGitHubRepositories(daniel, platform)).toEqual([]);
});

it("expires the Independent connector and deduplicates replacement without rebinding sources", async () => {
  let now = Date.parse("2026-01-02T00:00:00Z");
  const runtime = await createDemoRuntime(options({ now: () => new Date(now) }));
  const maya = actor("maya"), sam = actor("sam");
  const { githubManagement, sources } = runtime.state;
  const workspaceId = "workspace-checkout", scope = { workspaceId };
  const github = githubManagement(maya, "synthetic-owner"), another = githubManagement(sam, "synthetic-editor");
  const setup = await github.create(scope, { authentication: "github-fine-grained-token", operationId: "independent-setup", expiresAt: now + 60_000 });
  const token = "github_pat_" + "fixture".repeat(5);
  const submit = async (id: string) => {
    const start = await github.inspect(scope, id);
    const request = { ...pin(start), token };
    await github.submitPat(workspaceId, id, request);
    expect(await github.submitPat(workspaceId, id, request)).toMatchObject({ progress: "selecting" });
  };
  const operate = async (id: string, command: (current: GitHubManagedStatus) => GitHubManagementCommand) =>
    github.operate(scope, id, command(await github.inspect(scope, id)));
  const activate = async (id: string) => {
    await operate(id, view => ({ operation: "select", ...pin(view), repositoryIds: [61] }));
    await operate(id, view => ({ operation: "verify", ...pin(view) }));
    await operate(id, view => ({ operation: "enroll", ...pin(view), workspaceId, repositoryIds: [61] }));
    await operate(id, view => ({ operation: "activate", ...pin(view), workspaceId }));
  };
  await submit(setup.id);
  await activate(setup.id);
  await expect(another.inspect(scope, setup.id)).rejects.toThrow();
  expect((await sources.listConnectors(sam, workspaceId)).some(connector => connector.id === setup.id)).toBe(false);
  expect((await sources.listConnectors(maya, workspaceId)).some(connector => connector.id === setup.id)).toBe(true);
  const input = { name: "Independent runbooks", type: "git" as const, connectorId: setup.id,
    configuration: { repository: "61", branch: "main", directory: "docs", filePaths: [], extensions: [] } };
  const oldSource = await sources.createSource(maya, workspaceId, input);
  expect((await sources.syncSource(maya, workspaceId, oldSource.id)).outcome).toBe("created");
  now += 60_000;
  expect(await github.inspect(scope, setup.id)).toMatchObject({ progress: "activated", credentialStatus: "expired",
    shares: [{ kind: "independent-enrollment", shareRevision: null, usable: false }] });
  await expect(sources.syncSource(maya, workspaceId, oldSource.id)).rejects.toThrow();
  await expect(operate(setup.id, view => ({ operation: "activate", ...pin(view), workspaceId }))).rejects.toThrow();
  await expect(github.operate(scope, setup.id, { operation: "restrict", workspaceId, expectedRevision: 1, repositoryIds: [] })).rejects.toThrow();
  await operate(setup.id, view => ({ operation: "revoke", ...pin(view), workspaceId, credentialRevision: view.credentialRevision! }));
  await operate(setup.id, view => ({ operation: "cleanup", ...pin(view), workspaceId, credentialRevision: view.credentialRevision! }));
  const prior = await github.inspect(scope, setup.id);
  const request = { operation: "prepare-replacement" as const, ...pin(prior), operationId: "replace-pat", expiresAt: now + 120_000 };
  const [first, second] = await Promise.all([github.operate(scope, setup.id, request), github.operate(scope, setup.id, request)]);
  expect(first).toEqual(second);
  if (first.kind !== "status") throw new Error("Expected replacement setup");
  expect(first.setup.id).not.toBe(setup.id);
  await submit(first.setup.id);
  await expect(operate(first.setup.id, view => ({ operation: "select", ...pin(view), repositoryIds: [60,61] }))).rejects.toThrow();
  await activate(first.setup.id);
  expect(await runtime.state.identity.sources.findSource(workspaceId, oldSource.id)).toMatchObject({ connectorId: setup.id });
  await expect(sources.syncSource(maya, workspaceId, oldSource.id)).rejects.toThrow();
  const rebound = await sources.createSource(maya, workspaceId, { ...input, connectorId: first.setup.id, name: "Approved replacement runbooks" });
  expect((await sources.syncSource(maya, workspaceId, rebound.id)).outcome).toBe("created");
});

const fixtureTime = Date.parse("2026-01-02T00:00:00Z");
const setupRuntime = () => createDemoRuntime(options({ now: () => new Date(fixtureTime) }));
type Runtime = Awaited<ReturnType<typeof setupRuntime>>;
const platform = "workspace-platform", engineering = "workspace-engineering", checkout = "workspace-checkout";
const olivia = actor("olivia"), daniel = actor("daniel"), maya = actor("maya");
const activeSession = () => true;

async function enrollManaged(runtime: Runtime, targets = [platform]) {
  const github = runtime.state.githubManagement(olivia, "managed-r02");
  const setup = await github.create({}, { authentication: "github-installation", operationId: "app-r02" });
  const operate = async (make: (status: GitHubManagedStatus) => GitHubManagementCommand) =>
    github.operate({}, setup.id, make(await github.inspect({}, setup.id)));
  await operate(status => ({ operation: "admit-app", ...pin(status) }));
  const callback = await operate(status => ({ operation: "begin-installation", ...pin(status) }));
  if (callback.kind !== "fixture-installation") throw new Error("Expected a synthetic installation");
  await github.operate({}, setup.id, { operation: "complete-installation", state: callback.state, installationId: callback.installationId });
  await operate(status => ({ operation: "select", ...pin(status), repositoryIds: [60, 61] }));
  await operate(status => ({ operation: "verify", ...pin(status) }));
  await operate(status => ({ operation: "enroll", ...pin(status), workspaceId: targets[0]!, repositoryIds: [60, 61] }));
  await operate(status => ({ operation: "activate", ...pin(status), workspaceId: targets[0]! }));
  for (const workspaceId of targets.slice(1)) {
    await operate(status => ({ operation: "enroll", ...pin(status), workspaceId, repositoryIds: [60, 61] }));
  }
  return { github, id: setup.id, operate };
}

async function activateIndependent(runtime: Runtime, owner = maya, workspaceId = checkout) {
  const github = runtime.state.githubManagement(owner, "independent-r02");
  const scope = { workspaceId };
  const setup = await github.create(scope, { authentication: "github-fine-grained-token", operationId: "pat-r02", expiresAt: fixtureTime + 60_000 });
  await github.submitPat(workspaceId, setup.id, { ...pin(setup), token: "github_pat_" + "fixture".repeat(5) });
  const operate = async (make: (status: GitHubManagedStatus) => GitHubManagementCommand) =>
    github.operate(scope, setup.id, make(await github.inspect(scope, setup.id)));
  await operate(status => ({ operation: "select", ...pin(status), repositoryIds: [60, 61] }));
  await operate(status => ({ operation: "verify", ...pin(status) }));
  await operate(status => ({ operation: "enroll", ...pin(status), workspaceId, repositoryIds: [60, 61] }));
  await operate(status => ({ operation: "activate", ...pin(status), workspaceId }));
  return { github, scope, id: setup.id, operate };
}

// Raw writes below intentionally model inconsistent fixture records outside the supported application APIs.
function fixtureRecords(runtime: Runtime) {
  return Reflect.get(runtime.state.identity, "state") as {
    connectors: Map<string, Connector>;
    connectorShares: Map<string, ConnectorWorkspaceShare>;
    connectorResources: Map<string, ConnectorResource>;
    workspaces: Map<string, Workspace>;
    auditEvents: Map<string, AuditEvent>;
  };
}
const shareKey = (connectorId: string, workspaceId: string) => connectorId + ":share:" + workspaceId;
const repositoryKey = (connectorId: string, id: number) => connectorId + ":repository:" + id;
const sourceInput = (connectorId: string) => ({ name: "R02 selected runbooks", type: "git" as const, connectorId,
  configuration: { repository: "61", branch: "main", directory: "docs", filePaths: [], extensions: [] } });
async function builderInput(runtime: Runtime, id: string, ws: string, owner: ReturnType<typeof actor>) {
  const { data: { generation } } = await runtime.state.management.templates(owner, ws);
  return { template: { id: "github-repository-investigation", version: 1 }, generation,
    inputs: { name: "R02 selected runbooks", connectorId: id, repositoryIds: ["61"] }, optionalTools: [], optionalSkills: [] };
}
const successAudits = (runtime: Runtime, id: string) => [...fixtureRecords(runtime).auditEvents.values()]
  .filter(event => event.resourceId === id && event.outcome === "success");

it("withholds a Managed scope with an intentional same-revision subset inconsistency across consumers", async () => {
  const runtime = await setupRuntime();
  const { github, id, operate } = await enrollManaged(runtime, [platform, engineering]);
  const { compositionConnectors, executionService, identity, management, resourceGroups, sources } = runtime.state;
  const fromTemplate = await builderInput(runtime, id, platform, daniel);
  const profile = await management.publish(daniel, platform, { fromTemplate, profileId: null, expectedVersionId: null, expectedRevision: 0 });
  const input = sourceInput(id);
  const source = await sources.createSource(maya, engineering, input);
  expect((await sources.syncSource(maya, engineering, source.id)).outcome).toBe("created");
  expect((await github.inspect({}, id)).shares).toEqual(expect.arrayContaining([
    expect.objectContaining({ workspaceId: platform, repositoryIds: [60, 61], revision: 1, shareRevision: 1, usable: true })
  ]));

  const revision = identity.currentAccessRevision();
  const { connectorShares } = fixtureRecords(runtime);
  for (const ws of [platform, engineering]) {
    const key = shareKey(id, ws), row = connectorShares.get(key)!;
    connectorShares.set(key, { ...row, resourceIds: [repositoryKey(id, 60)] });
  }
  const actual = identity.fixtureGitHubProjection(id), audit = successAudits(runtime, id);
  expect(actual.shares).toHaveLength(2);
  expect(actual.shares.every(share => share.revision === 1)).toBe(true);
  expect(identity.currentAccessRevision()).toBe(revision);
  expect(await github.inspect({}, id)).toMatchObject({ selected: [60, 61], verifiedRepositoryIds: [60, 61],
    shares: expect.arrayContaining([platform, engineering].map(workspaceId =>
      expect.objectContaining({ workspaceId, status: "unavailable", repositoryIds: [], revision: 1, shareRevision: 1, usable: false }))) });
  expect((await compositionConnectors.listSharedResources(platform, id)).map(row => row.providerResourceId)).toEqual(["60"]);
  expect((await resourceGroups.library(daniel, platform, activeSession)).data.choices.filter(row => row.member.connectorId === id)
    .map(row => row.member.providerResourceId)).toEqual(["60"]);
  await expect(management.validateTemplate(daniel, platform, await builderInput(runtime, id, platform, daniel))).rejects.toThrow();
  await expect(executionService.create(daniel, platform, { agentProfileId: profile.id, idempotencyKey: "obsolete-r02-run",
    repositoryQuestion: { question: "Inspect the README." } })).rejects.toThrow();
  await expect(sources.previewSource(maya, engineering, input)).rejects.toThrow();
  await expect(sources.syncSource(maya, engineering, source.id)).rejects.toThrow();
  await expect(github.operate({}, id, { operation: "restrict", workspaceId: platform, expectedRevision: 1, repositoryIds: [61] })).rejects.toThrow();
  await expect(operate(status => ({ operation: "enroll", ...pin(status), workspaceId: "workspace-cloud", repositoryIds: [60] }))).rejects.toThrow();
  expect(identity.fixtureGitHubProjection(id)).toEqual(actual);
  expect(identity.currentAccessRevision()).toBe(revision);
  expect(successAudits(runtime, id)).toEqual(audit);
});

it.each([
  "missing connector", "disabled connector", "missing resource", "wrong connector resource",
  "wrong installation resource", "wrong provider resource", "incorrect capability", "missing share", "revoked share",
  "obsolete share revision", "workspace mode mismatch"
] as const)("fails closed on intentional Managed fixture inconsistency: %s", async change => {
  const runtime = await setupRuntime();
  const { github, id, operate } = await enrollManaged(runtime);
  const { connectors, connectorResources, connectorShares, workspaces } = fixtureRecords(runtime);
  const connector = connectors.get(id)!;
  const resource = connectorResources.get(repositoryKey(id, 61))!;
  const share = connectorShares.get(shareKey(id, platform))!;
  switch (change) {
    case "missing connector": connectors.delete(id); break;
    case "disabled connector": connectors.set(id, { ...connector, status: "disabled" }); break;
    case "missing resource": connectorResources.delete(resource.id); break;
    case "wrong connector resource": connectorResources.set(resource.id, { ...resource, connectorId: "wrong-connector" }); break;
    case "wrong installation resource": connectorResources.set(resource.id, { ...resource, installationId: "wrong-installation" }); break;
    case "wrong provider resource": connectorResources.set(resource.id, { ...resource, providerResourceId: "62" }); break;
    case "incorrect capability": connectorResources.set(resource.id, { ...resource, capabilities: [] }); break;
    case "missing share": connectorShares.delete(share.id); break;
    case "revoked share": connectorShares.set(share.id, { ...share, status: "revoked" }); break;
    case "obsolete share revision": connectorShares.set(share.id, { ...share, revision: 2 }); break;
    case "workspace mode mismatch": workspaces.set(platform, { ...workspaces.get(platform)!, connectorAccessMode: "independent" }); break;
  }
  const before = runtime.state.identity.fixtureGitHubProjection(id), audit = successAudits(runtime, id);
  expect(await github.inspect({}, id)).toMatchObject({ verifiedRepositoryIds: [60, 61],
    shares: [{ status: "unavailable", usable: false, repositoryIds: [] }] });
  await expect(operate(status => ({ operation: "activate", ...pin(status), workspaceId: platform }))).rejects.toThrow();
  await expect(github.operate({}, id, { operation: "restrict", workspaceId: platform, expectedRevision: 1, repositoryIds: [60] })).rejects.toThrow();
  expect(runtime.state.identity.fixtureGitHubProjection(id)).toEqual(before);
  expect(successAudits(runtime, id)).toEqual(audit);
});

it.each(["disabled connector", "incorrect owner", "missing personal inventory", "workspace mode mismatch"] as const)(
  "fails closed on intentional Independent fixture inconsistency: %s", async change => {
    const runtime = await setupRuntime();
    const { github, scope, id } = await activateIndependent(runtime);
    const { connectors, workspaces } = fixtureRecords(runtime);
    const inventory = Reflect.get(runtime.state.identity, "personalInventory") as Map<string, ConnectorResource[]>;
    const connector = connectors.get(id)!;
    switch (change) {
      case "disabled connector": connectors.set(id, { ...connector, status: "disabled" }); break;
      case "incorrect owner": connectors.set(id, { ...connector, createdBy: "user-sam" }); break;
      case "missing personal inventory": inventory.delete(id); break;
      case "workspace mode mismatch": workspaces.set(checkout, { ...workspaces.get(checkout)!, connectorAccessMode: "managed" }); break;
    }
    const before = runtime.state.identity.fixtureGitHubProjection(id);
    if (change === "workspace mode mismatch") await expect(github.inspect(scope, id)).rejects.toThrow();
    else expect(await github.inspect(scope, id)).toMatchObject({ progress: "activated",
      shares: [{ kind: "independent-enrollment", shareRevision: null, status: "unavailable", repositoryIds: [], usable: false }] });
    await expect(github.operate(scope, id, { operation: "restrict", workspaceId: checkout, expectedRevision: 1, repositoryIds: [60] })).rejects.toThrow();
    expect(runtime.state.identity.fixtureGitHubProjection(id)).toEqual(before);
  }
);

it("observes supported Independent credential retirement in an Agent Workspace and denies direct execution", async () => {
  const runtime = await setupRuntime();
  const { connectorGovernance, executionService, identity, management, sources, workspaces } = runtime.state;
  const workspace = await workspaces.create(olivia, { name: "R02 Independent agents", description: "", type: "agent", connectorAccessMode: "independent" });
  const { github, scope, id, operate } = await activateIndependent(runtime, olivia, workspace.id);
  const fromTemplate = await builderInput(runtime, id, workspace.id, olivia);
  const profile = await management.publish(olivia, workspace.id, { fromTemplate, profileId: null, expectedVersionId: null, expectedRevision: 0 });
  expect((await sources.listGitHubRepositories(olivia, workspace.id)).some(row => row.id === id)).toBe(true);
  expect((await sources.listGitHubRepositories(daniel, platform)).some(row => row.id === id)).toBe(false);
  await expect(github.inspect({ workspaceId: checkout }, id)).rejects.toThrow();
  const revision = identity.currentAccessRevision();
  const inspected = await connectorGovernance.inspect(olivia, workspace.id, id, activeSession);
  await connectorGovernance.revoke(olivia, workspace.id, id, null, inspected.data.revision, activeSession);
  expect(identity.currentAccessRevision()).toBeGreaterThan(revision);
  const before = identity.fixtureGitHubProjection(id), audit = successAudits(runtime, id);
  expect(await github.inspect(scope, id)).toMatchObject({ progress: "activated", credentialStatus: "revoked",
    shares: [{ kind: "independent-enrollment", shareRevision: null, status: "revoked", repositoryIds: [], usable: false }] });
  expect((await sources.listGitHubRepositories(olivia, workspace.id)).find(row => row.id === id)?.resources).toEqual([]);
  await expect(executionService.create(olivia, workspace.id, { agentProfileId: profile.id, idempotencyKey: "retired-r02-run",
    repositoryQuestion: { question: "Inspect the README." } })).rejects.toThrow();
  await expect(operate(status => ({ operation: "activate", ...pin(status), workspaceId: workspace.id }))).rejects.toThrow();
  expect(identity.fixtureGitHubProjection(id)).toEqual(before);
  expect(successAudits(runtime, id)).toEqual(audit);
});

it.each(["credential retirement", "workspace archive", "organisation policy"] as const)(
  "denies new Independent Knowledge sync after supported %s", async change => {
    const runtime = await setupRuntime();
    const { connectorGovernance, governance, identity, sources, workspaces } = runtime.state;
    const { github, scope, id } = await activateIndependent(runtime);
    const source = await sources.createSource(maya, checkout, sourceInput(id));
    expect((await sources.syncSource(maya, checkout, source.id)).outcome).toBe("created");
    const status = await github.inspect(scope, id);
    const old = identity.currentAccessRevision();
    if (change === "credential retirement") {
      const { data } = await connectorGovernance.inspect(maya, checkout, id, activeSession);
      await connectorGovernance.revoke(maya, checkout, id, null, data.revision, activeSession);
      expect(await github.inspect(scope, id)).toMatchObject({ credentialStatus: "revoked", shares: [{ usable: false }] });
      expect((await sources.listConnectors(maya, checkout)).find(row => row.id === id)?.resources).toEqual([]);
    } else {
      if (change === "workspace archive") await workspaces.archive(maya, checkout);
      else await governance.updateConnectorPolicy(olivia, { allowIndependentConnectors: false, expectedAllowIndependentConnectors: true });
      await expect(github.inspect(scope, id)).rejects.toThrow();
    }
    expect(identity.currentAccessRevision()).toBeGreaterThan(old);
    const before = identity.fixtureGitHubProjection(id), audit = successAudits(runtime, id);
    await expect(sources.syncSource(maya, checkout, source.id)).rejects.toThrow();
    await expect(github.operate(scope, id, { operation: "activate", ...pin(status), workspaceId: checkout })).rejects.toThrow();
    expect(identity.fixtureGitHubProjection(id)).toEqual(before);
    expect(successAudits(runtime, id)).toEqual(audit);
  }
);

it.each(["managed", "independent"] as const)("withholds a GitHub scope after a reviewed %s workspace mode change", async from => {
  const runtime = await setupRuntime();
  const { identity, migrations, simulationGeneration, sources, workspaces } = runtime.state;
  const workspace = await workspaces.create(olivia, { name: "R02 mode migration", description: "", type: "agent", connectorAccessMode: from });
  const { github, id } = from === "managed" ? await enrollManaged(runtime, [workspace.id]) : await activateIndependent(runtime, olivia, workspace.id);
  const scope = from === "managed" ? {} : { workspaceId: workspace.id };
  const original = await github.inspect(scope, id);
  const previous = identity.currentAccessRevision();
  await expect(workspaces.update(olivia, workspace.id, { name: workspace.name, description: "", connectorAccessMode: from === "managed" ? "independent" : "managed" }))
    .rejects.toThrow();
  const { data: plan } = await migrations.assess(olivia, workspace.id, { generation: simulationGeneration,
    to: from === "managed" ? "independent" : "managed", groupAction: "retain" }, "r02-mode", activeSession);
  expect(plan.status).toBe("ready");
  const { data: completed } = await migrations.decide(olivia, workspace.id, plan.id, {
    generation: plan.generation, expectedRevision: plan.revision, decision: "confirm"
  }, "r02-mode", activeSession);
  expect(completed.status).toBe("completed");
  expect(identity.currentAccessRevision()).toBeGreaterThan(previous);
  const before = identity.fixtureGitHubProjection(id), audit = successAudits(runtime, id);
  if (from === "managed") expect(await github.inspect(scope, id)).toMatchObject({
    shares: [{ status: "unavailable", repositoryIds: [], usable: false }]
  });
  else await expect(github.inspect(scope, id)).rejects.toThrow();
  expect((await sources.listGitHubRepositories(olivia, workspace.id)).some(row => row.id === id)).toBe(false);
  await expect(github.operate(scope, id, { operation: "activate", ...pin(original), workspaceId: workspace.id })).rejects.toThrow();
  expect(identity.fixtureGitHubProjection(id)).toEqual(before);
  expect(successAudits(runtime, id)).toEqual(audit);
});

it("keeps the existing generic connector and share editing fences on managed GitHub fixtures", async () => {
  const runtime = await setupRuntime();
  const { id: app } = await enrollManaged(runtime);
  const { id: pat } = await activateIndependent(runtime);
  const { identity, sources } = runtime.state;
  const before = [identity.fixtureGitHubProjection(app), identity.fixtureGitHubProjection(pat)];
  const revision = identity.currentAccessRevision();
  await expect(sources.saveOrganisationShare(olivia, app, { workspaceId: platform, expectedRevision: 1,
    resourceIds: [repositoryKey(app, 60)], status: "active" })).rejects.toThrow();
  await expect(sources.updateConnector(maya, checkout, pat, null)).rejects.toThrow();
  expect([identity.fixtureGitHubProjection(app), identity.fixtureGitHubProjection(pat)]).toEqual(before);
  expect(identity.currentAccessRevision()).toBe(revision);
});

it("fences a fixture inventory withdrawal committed between management planning and projection", async () => {
  const runtime = await setupRuntime();
  const { github, scope, id } = await activateIndependent(runtime);
  const { identity, sources } = runtime.state;
  const old = identity.currentAccessRevision(), audit = successAudits(runtime, id);
  const project = identity.projectFixtureGitHub.bind(identity);
  const race = vi.spyOn(identity, "projectFixtureGitHub").mockImplementationOnce(async (...args) => {
    expect(await identity.withdrawPersonalResource(id, "60", old)).toBe(true);
    return project(...args);
  });
  try {
    await expect(github.operate(scope, id, { operation: "restrict", workspaceId: checkout, expectedRevision: 1, repositoryIds: [60] })).rejects.toThrow();
    expect(race).toHaveBeenCalledOnce();
  } finally {
    race.mockRestore();
  }
  expect(identity.currentAccessRevision()).toBe(old + 1);
  expect(identity.fixtureGitHubProjection(id).resources.map(resource => resource.providerResourceId)).toEqual(["61"]);
  expect(await github.inspect(scope, id)).toMatchObject({ selected: [60, 61], shares: [{
    revision: 1, status: "unavailable", repositoryIds: [], usable: false
  }] });
  expect((await sources.listConnectors(maya, checkout)).find(row => row.id === id)?.resources.map(row => row.providerResourceId)).toEqual(["61"]);
  expect(successAudits(runtime, id)).toEqual(audit);
});

it("limits Managed replacement to verified retained scope and fences later workspace archival", async () => {
  const runtime = await setupRuntime();
  const { github, id, operate } = await enrollManaged(runtime);
  const restrict = { operation: "restrict" as const, workspaceId: platform, expectedRevision: 1, repositoryIds: [60] };
  const restricted = await github.operate({}, id, restrict);
  expect(await github.operate({}, id, restrict)).toEqual(restricted);
  await expect(github.operate({}, id, { ...restrict, repositoryIds: [] })).rejects.toThrow();
  await operate(status => ({ operation: "revoke", ...pin(status), workspaceId: platform, credentialRevision: status.credentialRevision! }));
  await operate(status => ({ operation: "cleanup", ...pin(status), workspaceId: platform, credentialRevision: status.credentialRevision! }));
  await operate(status => ({ operation: "release", ...pin(status), workspaceId: platform, credentialRevision: status.credentialRevision! }));
  const disabled = await github.inspect({}, id);
  const request = { operation: "prepare-replacement" as const, ...pin(disabled), operationId: "app-r02-replacement", expiresAt: null };
  const first = await github.operate({}, id, request);
  expect(await github.operate({}, id, request)).toEqual(first);
  if (first.kind !== "status") throw new Error("Expected a replacement");
  const replacement = first.setup.id;
  const next = async (make: (status: GitHubManagedStatus) => GitHubManagementCommand) =>
    github.operate({}, replacement, make(await github.inspect({}, replacement)));
  await next(status => ({ operation: "admit-app", ...pin(status) }));
  const callback = await next(status => ({ operation: "begin-installation", ...pin(status) }));
  if (callback.kind !== "fixture-installation") throw new Error("Expected a synthetic installation");
  await github.operate({}, replacement, { operation: "complete-installation", state: callback.state, installationId: callback.installationId });
  expect(await next(status => ({ operation: "discover", ...pin(status), page: 1 }))).toMatchObject({
    kind: "discovery", result: { repositories: [expect.objectContaining({ id: 60 })] }
  });
  await expect(next(status => ({ operation: "select", ...pin(status), repositoryIds: [61] }))).rejects.toThrow();
  await next(status => ({ operation: "select", ...pin(status), repositoryIds: [60] }));
  await next(status => ({ operation: "verify", ...pin(status) }));
  await next(status => ({ operation: "enroll", ...pin(status), workspaceId: platform, repositoryIds: [60] }));
  await runtime.state.workspaces.archive(daniel, platform);
  await expect(next(status => ({ operation: "activate", ...pin(status), workspaceId: platform }))).rejects.toThrow();
  expect(await github.inspect({}, id)).toMatchObject({ replacementAvailable: false, credentialStatus: "revoked" });
  expect(runtime.state.identity.fixtureGitHubProjection(id).connector?.status).toBe("disabled");
  expect(runtime.state.identity.fixtureGitHubProjection(replacement).connector).toBeNull();
  expect(successAudits(runtime, replacement)).toEqual([]);
});
