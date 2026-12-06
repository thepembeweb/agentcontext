import { expect, it } from "vitest";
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
