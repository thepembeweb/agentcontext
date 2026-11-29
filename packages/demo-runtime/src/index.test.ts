import { describe, expect, it } from "vitest";
import type { DurableIdentityRepository, DurableIdentityState, PasswordHasher, SessionTokenProvider } from "@agentcontext/ports";
import { BrowserDemoPasswordHasher, BrowserDemoTokenProvider, createDemoRuntime, demoOrganisation, demoPassword, demoScenarios, demoUsers } from "./index";

const clock = { now: () => new Date("2026-01-02T00:00:00.000Z") };
const hasher: PasswordHasher = {
  hash: async (value) => `synthetic-hash:${value}`,
  verify: async (value, hash) => hash === `synthetic-hash:${value}`
};
let sequence = 0;
const tokens: SessionTokenProvider = {
  issue: async () => {
    sequence += 1;
    const token = `synthetic-token-${sequence}`;
    return { token, tokenHash: `synthetic-hash:${token}` };
  },
  hash: async (token) => `synthetic-hash:${token}`,
  verify: async (token, hash) => hash === `synthetic-hash:${token}`
};

describe("shared demo runtime", () => {
  const publishDocument = async (runtime: Awaited<ReturnType<typeof createDemoRuntime>>, documentId: string,
    author: { principalId: string; organisationId: string; requestId: string },
    reviewer: { principalId: string; organisationId: string; requestId: string }) => {
    const document = await runtime.state.knowledge.getDocument(author, "workspace-engineering", documentId);
    if (!document.currentDraftRevisionId) throw new Error("Missing draft revision");
    const resources = [
      { resourceType: "knowledge-document" as const, resourceId: document.id },
      { resourceType: "knowledge-collection" as const, resourceId: document.collectionId },
      ...(document.refinerySource ? [{ resourceType: "knowledge-source" as const, resourceId: document.refinerySource.sourceId }] : [])
    ];
    for (const resource of resources) {
      await runtime.state.resourceGrants.add(author, "workspace-engineering", {
        ...resource, subjectType: "user", subjectId: reviewer.principalId, actions: ["knowledge:publish"],
        effect: "allow", expiresAt: null
      });
    }
    const review = await runtime.state.publication.submit(author, "workspace-engineering", documentId, document.currentDraftRevisionId);
    const approved = await runtime.state.publication.approve(reviewer, "workspace-engineering", review.id, review.version);
    await runtime.state.publication.publish(author, "workspace-engineering", approved.id, approved.version);
  };

  const createManualDocument = async (runtime: Awaited<ReturnType<typeof createDemoRuntime>>,
    author: { principalId: string; organisationId: string; requestId: string }, title: string, slug: string, markdown: string) => {
    const collection = await runtime.state.knowledge.createCollection(author, "workspace-engineering",
      { name: `${title} collection`, description: "", tags: [], reviewIntervalDays: null });
    return runtime.state.knowledge.createDocument(author, "workspace-engineering", {
      collectionId: collection.id, title, slug, description: "", tags: [], markdown, changeSummary: "Initial publication"
    });
  };

  it("allows twenty members to use one installation only in explicitly shared workspaces", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const admin = { principalId: "user-olivia", organisationId: demoOrganisation.id, requestId: "request" };
    const maya = { ...admin, principalId: "user-maya" };
    const second = await runtime.state.workspaces.create(admin, { name: "Second shared knowledge", description: "", type: "knowledge" });
    const connector = await runtime.state.sources.createOrganisationConnector(admin,
      { name: "Shared", provider: "github", configuration: { accountLabel: "" } });
    const resource = connector.resources[0]!;
    for (const workspaceId of ["workspace-engineering", second.id]) {
      await runtime.state.sources.saveOrganisationShare(admin, connector.id,
        { workspaceId, resourceIds: [resource.id], status: "active", expectedRevision: null });
    }
    const template = await runtime.state.identity.accounts.findById("user-maya");
    if (!template) throw new Error("Missing demo account");
    for (let index = 0; index < 20; index++) {
      const id = `shared-user-${index}`;
      const email = `${id}@example.test`;
      expect(await runtime.state.identity.accounts.create({
        user: { ...template.user, id, email, displayName: id },
        credential: { ...template.credential, userId: id }
      })).toBe(true);
      const workspaceId = index < 10 ? "workspace-engineering" : second.id;
      await runtime.state.workspaces.addMember(index < 10 ? maya : admin, workspaceId, email, "viewer");
      const actor = { ...admin, principalId: id };
      expect((await runtime.state.sources.previewSource(actor, workspaceId, {
        name: "Shared source", type: "git", connectorId: connector.id,
        configuration: { repository: resource.providerResourceId, branch: "main", directory: "", filePaths: [], extensions: [] }
      })).items).toHaveLength(2);
      await expect(runtime.state.sources.listConnectors(actor, index < 10 ? second.id : "workspace-engineering")).rejects.toThrow();
    }
    expect(await runtime.state.identity.sources.findConnectorInstallation(connector.id)).toEqual(connector.installation);
  });

  it.each(["jira", "confluence"] as const)("limits managed %s selections to shared stable resources", async (provider) => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const admin = { principalId: "user-olivia", organisationId: demoOrganisation.id, requestId: "request" };
    const maya = { ...admin, principalId: "user-maya" };
    const connector = await runtime.state.sources.createOrganisationConnector(admin,
      { name: "Shared", provider, configuration: { accountLabel: "" } });
    const [allowed, excluded] = connector.resources;
    if (!allowed || !excluded) throw new Error("Missing simulated resources");
    await runtime.state.sources.saveOrganisationShare(admin, connector.id,
      { workspaceId: "workspace-engineering", resourceIds: [allowed.id], status: "active", expectedRevision: null });
    const selection = (resourceId: string) => provider === "jira"
      ? { name: "Project", type: "jira" as const, connectorId: connector.id,
        configuration: { project: resourceId, issue: null, jql: null, issueType: null } }
      : { name: "Space", type: "confluence" as const, connectorId: connector.id,
        configuration: { space: resourceId, pageUrl: null, pageId: null, includeChildren: true } };
    expect((await runtime.state.sources.previewSource(maya, "workspace-engineering", selection(allowed.providerResourceId))).items).toHaveLength(1);
    await expect(runtime.state.sources.previewSource(maya, "workspace-engineering", selection(excluded.providerResourceId))).rejects.toThrow();
    const expansive = provider === "jira"
      ? { name: "Query", type: "jira" as const, connectorId: connector.id,
        configuration: { project: allowed.providerResourceId, issue: null, jql: "project is not empty", issueType: null } }
      : { name: "Page", type: "confluence" as const, connectorId: connector.id,
        configuration: { space: allowed.providerResourceId, pageUrl: "https://example.test/page", pageId: null, includeChildren: false } };
    await expect(runtime.state.sources.previewSource(maya, "workspace-engineering", expansive)).rejects.toThrow();
  });

  it("requires explicit Confluence page or page-tree sharing and uses stable page identifiers", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const admin = { principalId: "user-olivia", organisationId: demoOrganisation.id, requestId: "request" };
    const maya = { ...admin, principalId: "user-maya" };
    const connector = await runtime.state.sources.createOrganisationConnector(admin,
      { name: "Managed Confluence", provider: "confluence", configuration: { accountLabel: "" } });
    const page = connector.resources.find((resource) => resource.providerResourceId === "page-checkout-architecture");
    const tree = connector.resources.find((resource) => resource.providerResourceId === "tree:page-checkout-architecture");
    if (!page || !tree) throw new Error("Missing synthetic Confluence page resources");
    const share = (resourceId: string, expectedRevision: number | null) =>
      runtime.state.sources.saveOrganisationShare(admin, connector.id, {
        workspaceId: "workspace-engineering", resourceIds: [resourceId], status: "active", expectedRevision
      });
    const pageSelection = (includeChildren: boolean) => ({
      name: "Checkout architecture", type: "confluence" as const, connectorId: connector.id,
      configuration: { pageUrl: null, space: null, pageId: "page-checkout-architecture", includeChildren }
    });

    await share(page.id, null);
    const selectedPage = await runtime.state.sources.previewSource(maya, "workspace-engineering", pageSelection(false));
    expect(selectedPage.items.map((item) => item.externalResourceId)).toEqual(["page-checkout-architecture"]);
    await expect(runtime.state.sources.previewSource(maya, "workspace-engineering", pageSelection(true))).rejects.toThrow();
    await expect(runtime.state.sources.previewSource(maya, "workspace-engineering", {
      ...pageSelection(false), configuration: { ...pageSelection(false).configuration, pageUrl: "https://example.test/page" }
    })).rejects.toThrow();

    await share(tree.id, 1);
    const selectedTree = await runtime.state.sources.previewSource(maya, "workspace-engineering", pageSelection(true));
    expect(selectedTree.items.map((item) => item.externalResourceId)).toEqual(["tree:page-checkout-architecture"]);
    await expect(runtime.state.sources.previewSource(maya, "workspace-engineering", pageSelection(false))).rejects.toThrow();
  });

  it("rechecks original managed resources for snapshots, ingestion and refinement after share changes", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const session = await runtime.state.authentication.login("maya@example.test", demoPassword, "client", "request");
    const maya = { principalId: session.user.id, organisationId: demoOrganisation.id, requestId: "request" };
    const admin = { ...maya, principalId: "user-olivia" };
    const authenticate = async (state: typeof runtime.state) => {
      const user = await state.authentication.authenticateMutation(session.token, session.csrfToken);
      return { ...maya, principalId: user.id };
    };
    const connector = await runtime.state.sources.createOrganisationConnector(admin,
      { name: "Shared", provider: "github", configuration: { accountLabel: "" } });
    const [first, second] = connector.resources;
    if (!first || !second) throw new Error("Missing simulated resources");
    const share = (resourceIds: string[], expectedRevision: number | null, status: "active" | "revoked" = "active") =>
      runtime.state.sources.saveOrganisationShare(admin, connector.id, { workspaceId: "workspace-engineering", resourceIds, status, expectedRevision });
    await share([first.id, second.id], null);
    expect(await runtime.state.sources.listConnectors(maya, "workspace-checkout")).toEqual([]);
    const input = { name: "Shared source", type: "git" as const, connectorId: connector.id,
      configuration: { repository: first.providerResourceId, branch: "main", directory: "", filePaths: [], extensions: [] } };
    const source = await runtime.state.sources.createSource(maya, "workspace-engineering", input);
    const sync = await runtime.state.sources.syncSource(maya, "workspace-engineering", source.id);
    if (!sync.job) throw new Error("Missing ingestion job");
    expect(sync.snapshots[0]?.metadata).toMatchObject({ managedResourceId: first.id, providerResourceId: first.providerResourceId });
    await runtime.runIngestion("workspace-engineering", sync.job.id, authenticate);
    const refinery = await runtime.runRefinery("workspace-engineering", authenticate, (service, user) =>
      service.prepareCreate(user, "workspace-engineering", { ingestionJobId: sync.job!.id, title: "Test", objective: "architecture" }));
    await runtime.state.sources.updateSource(maya, "workspace-engineering", source.id,
      { ...input, configuration: { ...input.configuration, repository: second.providerResourceId } });
    await share([second.id], 1);
    expect(await runtime.state.sources.listSources(maya, "workspace-engineering")).toHaveLength(1);
    expect(await runtime.state.sources.listSnapshots(maya, "workspace-engineering", source.id)).toEqual([]);
    expect(await runtime.state.ingestion.list(maya, "workspace-engineering")).toEqual([]);
    expect(await runtime.state.refinery.list(maya, "workspace-engineering")).toEqual([]);
    await expect(runtime.state.refinery.get(maya, "workspace-engineering", refinery.session.id)).rejects.toThrow();
    await share([first.id, second.id], 2);
    expect(await runtime.state.sources.listSnapshots(maya, "workspace-engineering", source.id)).toHaveLength(2);
    expect(await runtime.state.ingestion.get(maya, "workspace-engineering", sync.job.id)).toMatchObject({ status: "completed" });
    expect(await runtime.state.refinery.get(maya, "workspace-engineering", refinery.session.id)).toMatchObject({ session: { id: refinery.session.id } });
    await share([first.id, second.id], 3, "revoked");
    expect(await runtime.state.sources.listSources(maya, "workspace-engineering")).toEqual([]);
  });

  it("revalidates managed-source provenance during retrieval and keeps manual knowledge accessible", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const maya = { principalId: "user-maya", organisationId: demoOrganisation.id, requestId: "request" };
    const sam = { ...maya, principalId: "user-sam" };
    const admin = { ...maya, principalId: "user-olivia" };
    const connector = await runtime.state.sources.createOrganisationConnector(admin,
      { name: "Managed retrieval source", provider: "confluence", configuration: { accountLabel: "" } });
    const page = connector.resources.find((resource) => resource.providerResourceId === "page-checkout-architecture");
    if (!page) throw new Error("Missing synthetic Confluence page");
    await runtime.state.sources.saveOrganisationShare(admin, connector.id,
      { workspaceId: "workspace-engineering", resourceIds: [page.id], status: "active", expectedRevision: null });
    const source = await runtime.state.sources.createSource(maya, "workspace-engineering", {
      name: "Checkout page", type: "confluence", connectorId: connector.id,
      configuration: { space: null, pageUrl: null, pageId: page.providerResourceId, includeChildren: false }
    });
    const sync = await runtime.state.sources.syncSource(maya, "workspace-engineering", source.id);
    if (!sync.job) throw new Error("Missing ingestion job");
    await runtime.runIngestion("workspace-engineering", sync.job.id, async () => maya);
    const session = await runtime.runRefinery("workspace-engineering", async () => maya, (service, actor) =>
      service.prepareCreate(actor, "workspace-engineering", {
        ingestionJobId: sync.job!.id, title: "Checkout sourced architecture", objective: "Checkout timeout design"
      }));
    const generated = await runtime.runRefinery("workspace-engineering", async () => maya, (service, actor) =>
      service.prepareGenerate(actor, "workspace-engineering", session.session.id, session.version));
    const reviewed = await runtime.state.refinery.review(maya, "workspace-engineering", generated.session.id, generated.version);
    const collection = await runtime.state.knowledge.createCollection(maya, "workspace-engineering",
      { name: "Sourced architecture", description: "", tags: [], reviewIntervalDays: null });
    const derived = await runtime.state.refinery.convert(maya, "workspace-engineering", reviewed.session.id, {
      collectionId: collection.id, title: "Sourced checkout architecture", slug: "sourced-checkout-architecture",
      description: "", tags: [], changeSummary: "Refined source content", expectedVersion: reviewed.version
    });
    await publishDocument(runtime, derived.id, maya, sam);

    const manual = await createManualDocument(runtime, maya, "Manual deployment handbook", "manual-deployment-handbook",
      "# Manual deployment handbook\n\nManually authored operational guidance for stable deployments.");
    await publishDocument(runtime, manual.id, maya, sam);
    const publishedDerived = await runtime.state.identity.knowledge.findDocument("workspace-engineering", derived.id);
    const initial = await runtime.state.retrieval.search(maya, "workspace-engineering",
      { query: "checkout architecture", strategy: "lexical", topK: 10 });
    const derivedResult = initial.find((result) => result.documentId === derived.id &&
      result.citation.revisionId === publishedDerived?.publishedRevisionId);
    expect(derivedResult).toBeDefined();
    if (!derivedResult) throw new Error("Missing published Refinery result");
    await expect(runtime.state.retrieval.getCitation(maya, "workspace-engineering", derived.id,
      derivedResult.revisionId, derivedResult.chunkId)).resolves.toEqual(derivedResult.citation);
    expect((await runtime.state.retrieval.accessibleReferenceIds(maya, "workspace-engineering")).documentIds.has(derived.id)).toBe(true);

    const listChunks = runtime.state.identity.retrieval.listChunks.bind(runtime.state.identity.retrieval);
    let revoked = false;
    runtime.state.identity.retrieval.listChunks = async (workspaceId) => {
      const chunks = await listChunks(workspaceId);
      if (!revoked) {
        revoked = true;
        await runtime.state.sources.saveOrganisationShare(admin, connector.id,
          { workspaceId: "workspace-engineering", resourceIds: [page.id], status: "revoked", expectedRevision: 1 });
      }
      return chunks;
    };
    // The mid-flight revocation triggers a rerun against the final authorised set:
    // no stale derived results, counts or citations leak.
    const reran = await runtime.state.retrieval.search(maya, "workspace-engineering",
      { query: "checkout architecture", strategy: "lexical", topK: 10 });
    expect(reran.some((result) => result.documentId === derived.id)).toBe(false);

    const manualResults = await runtime.state.retrieval.search(maya, "workspace-engineering",
      { query: "manually authored operational guidance", strategy: "lexical", topK: 10 });
    expect(manualResults.some((result) => result.documentId === manual.id)).toBe(true);
    expect(manualResults.some((result) => result.documentId === derived.id)).toBe(false);
    await expect(runtime.state.retrieval.getCitation(maya, "workspace-engineering", derived.id,
      derivedResult.revisionId, derivedResult.chunkId)).rejects.toThrow("Citation not found");
    const manualResult = manualResults.find((result) => result.documentId === manual.id);
    if (!manualResult) throw new Error("Missing manually authored result");
    await expect(runtime.state.retrieval.getCitation(maya, "workspace-engineering", manual.id,
      manualResult.revisionId, manualResult.chunkId)).resolves.toEqual(manualResult.citation);
    expect((await runtime.state.retrieval.accessibleReferenceIds(maya, "workspace-engineering")).documentIds.has(derived.id)).toBe(false);
  });

  it("fences an in-flight retrieval when an expiring resource denial changes access state", async () => {
    let now = new Date("2026-01-02T00:00:00.000Z");
    const mutableClock = { now: () => new Date(now) };
    const runtime = await createDemoRuntime({ clock: mutableClock, hasher, tokens });
    const maya = { principalId: "user-maya", organisationId: demoOrganisation.id, requestId: "request" };
    const sam = { ...maya, principalId: "user-sam" };
    const document = await createManualDocument(runtime, maya, "Expiring grant guide", "expiring-grant-guide",
      "# Expiring grant guide\n\nA deterministic retrieval grant expiry scenario.");
    await publishDocument(runtime, document.id, maya, sam);

    const listChunks = runtime.state.identity.retrieval.listChunks.bind(runtime.state.identity.retrieval);
    let changed = false;
    runtime.state.identity.retrieval.listChunks = async (workspaceId) => {
      const chunks = await listChunks(workspaceId);
      if (!changed) {
        changed = true;
        const expiresAt = new Date(now.getTime() + 1000).toISOString();
        await runtime.state.resourceGrants.add(maya, "workspace-engineering", {
          resourceType: "knowledge-document", resourceId: document.id, subjectType: "user", subjectId: sam.principalId,
          actions: ["knowledge:read"], effect: "deny", expiresAt
        });
      }
      return chunks;
    };
    // The denial lands mid-search: retrieval reruns and reports the denied state consistently.
    await expect(runtime.state.retrieval.search(sam, "workspace-engineering",
      { query: "deterministic retrieval grant expiry", strategy: "lexical", topK: 10 })).resolves.toEqual([]);

    // Expiry restores access purely through the injected clock, without an access-revision change.
    now = new Date(now.getTime() + 2000);
    const results = await runtime.state.retrieval.search(sam, "workspace-engineering",
      { query: "deterministic retrieval grant expiry", strategy: "lexical", topK: 10 });
    expect(results.some((result) => result.documentId === document.id)).toBe(true);
  });

  it("rechecks the organisation Independent-connector restriction before returning refinery citations", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const maya = { principalId: "user-maya", organisationId: demoOrganisation.id, requestId: "request" };
    const admin = { ...maya, principalId: "user-olivia" };
    const connector = await runtime.state.sources.createConnector(maya, "workspace-checkout",
      { name: "Independent retrieval source", provider: "github", configuration: { accountLabel: "" } });
    const source = await runtime.state.sources.createSource(maya, "workspace-checkout", {
      name: "Checkout repository", type: "git", connectorId: connector.id,
      configuration: { repository: "repo-checkout", branch: "main", directory: "", filePaths: [], extensions: [] }
    });
    const sync = await runtime.state.sources.syncSource(maya, "workspace-checkout", source.id);
    if (!sync.job) throw new Error("Missing ingestion job");
    await runtime.runIngestion("workspace-checkout", sync.job.id, async () => maya);
    const session = await runtime.runRefinery("workspace-checkout", async () => maya, (service, actor) =>
      service.prepareCreate(actor, "workspace-checkout", {
        ingestionJobId: sync.job!.id, title: "Independent checkout notes", objective: "checkout retry timeout"
      }));
    const generated = await runtime.runRefinery("workspace-checkout", async () => maya, (service, actor) =>
      service.prepareGenerate(actor, "workspace-checkout", session.session.id, session.version));
    const reviewed = await runtime.state.refinery.review(maya, "workspace-checkout", generated.session.id, generated.version);
    const collection = await runtime.state.identity.knowledge.findCollection("workspace-checkout", "collection-checkout");
    if (!collection) throw new Error("Missing checkout collection");
    const document = await runtime.state.refinery.convert(maya, "workspace-checkout", reviewed.session.id, {
      collectionId: collection.id, title: "Independent checkout notes", slug: "independent-checkout-notes",
      description: "", tags: [], changeSummary: "Refined source content", expectedVersion: reviewed.version
    });
    if (!document.currentDraftRevisionId) throw new Error("Missing draft revision");
    const review = await runtime.state.publication.submit(maya, "workspace-checkout", document.id, document.currentDraftRevisionId);
    const approved = await runtime.state.publication.approve(maya, "workspace-checkout", review.id, review.version);
    await runtime.state.publication.publish(maya, "workspace-checkout", approved.id, approved.version);

    const listChunks = runtime.state.identity.retrieval.listChunks.bind(runtime.state.identity.retrieval);
    let restricted = false;
    runtime.state.identity.retrieval.listChunks = async (workspaceId) => {
      const chunks = await listChunks(workspaceId);
      if (!restricted) {
        restricted = true;
        await runtime.state.governance.updateConnectorPolicy(admin,
          { allowIndependentConnectors: false, expectedAllowIndependentConnectors: true });
      }
      return chunks;
    };
    // The mid-flight restriction triggers a rerun against the final authorised set.
    await expect(runtime.state.retrieval.search(maya, "workspace-checkout",
      { query: "checkout retry timeout", strategy: "lexical", topK: 10 })).resolves.toEqual([]);
    await expect(runtime.state.retrieval.search(maya, "workspace-checkout",
      { query: "checkout retry timeout", strategy: "lexical", topK: 10 })).resolves.toEqual([]);
  });

  it("revalidates publication eligibility after ranking", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const maya = { principalId: "user-maya", organisationId: demoOrganisation.id, requestId: "request" };
    const sam = { ...maya, principalId: "user-sam" };
    const document = await createManualDocument(runtime, maya, "Publication eligibility guide", "publication-eligibility-guide",
      "# Publication eligibility guide\n\nA searchable publication eligibility regression.");
    await publishDocument(runtime, document.id, maya, sam);
    const publication = (await runtime.state.identity.publication.listPublications("workspace-engineering", document.id))[0];
    if (!publication) throw new Error("Missing indexed publication");

    const listChunks = runtime.state.identity.retrieval.listChunks.bind(runtime.state.identity.retrieval);
    let archived = false;
    runtime.state.identity.retrieval.listChunks = async (workspaceId) => {
      const chunks = await listChunks(workspaceId);
      if (!archived) {
        archived = true;
        await runtime.state.publication.archive(maya, "workspace-engineering", document.id, publication.id);
      }
      return chunks;
    };
    // The mid-flight archive triggers a rerun against the final publication state.
    await expect(runtime.state.retrieval.search(maya, "workspace-engineering",
      { query: "searchable publication eligibility", strategy: "lexical", topK: 10 })).resolves.toEqual([]);
    await expect(runtime.state.retrieval.search(maya, "workspace-engineering",
      { query: "searchable publication eligibility", strategy: "lexical", topK: 10 })).resolves.toEqual([]);
  });

  it("fences an in-flight refinement after a managed share is revoked", async () => {
    let release!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const runtime = await createDemoRuntime({ clock, hasher, tokens, refineryWorkflow: async (transition) => {
      markStarted(); await gate; return transition();
    } });
    const session = await runtime.state.authentication.login("maya@example.test", demoPassword, "client", "request");
    const maya = { principalId: session.user.id, organisationId: demoOrganisation.id, requestId: "request" };
    const admin = { ...maya, principalId: "user-olivia" };
    const authenticate = async (state: typeof runtime.state) => {
      const user = await state.authentication.authenticateMutation(session.token, session.csrfToken);
      return { ...maya, principalId: user.id };
    };
    const connector = await runtime.state.sources.createOrganisationConnector(admin,
      { name: "Shared", provider: "confluence", configuration: { accountLabel: "" } });
    const resource = connector.resources[0]!;
    await runtime.state.sources.saveOrganisationShare(admin, connector.id,
      { workspaceId: "workspace-engineering", resourceIds: [resource.id], status: "active", expectedRevision: null });
    const source = await runtime.state.sources.createSource(maya, "workspace-engineering", {
      name: "Page", type: "confluence", connectorId: connector.id,
      configuration: { space: resource.providerResourceId, pageUrl: null, pageId: null, includeChildren: true }
    });
    const sync = await runtime.state.sources.syncSource(maya, "workspace-engineering", source.id);
    if (!sync.job) throw new Error("Missing ingestion job");
    await runtime.runIngestion("workspace-engineering", sync.job.id, authenticate);
    const execution = runtime.runRefinery("workspace-engineering", authenticate, (service, user) =>
      service.prepareCreate(user, "workspace-engineering", { ingestionJobId: sync.job!.id, title: "Test", objective: "architecture" }));
    await started;
    await runtime.run(() => runtime.state.sources.saveOrganisationShare(admin, connector.id,
      { workspaceId: "workspace-engineering", resourceIds: [resource.id], status: "revoked", expectedRevision: 1 }));
    release();
    await expect(execution).rejects.toThrow();
    expect(await runtime.state.identity.refinery.list("workspace-engineering")).toEqual([]);
  });

  it("fences an in-flight ingestion after a managed share is revoked", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const session = await runtime.state.authentication.login("maya@example.test", demoPassword, "client", "request");
    const maya = { principalId: session.user.id, organisationId: demoOrganisation.id, requestId: "request" };
    const admin = { ...maya, principalId: "user-olivia" };
    const connector = await runtime.state.sources.createOrganisationConnector(admin,
      { name: "Shared", provider: "github", configuration: { accountLabel: "" } });
    const resource = connector.resources[0]!;
    const share = { workspaceId: "workspace-engineering", resourceIds: [resource.id] };
    await runtime.state.sources.saveOrganisationShare(admin, connector.id, { ...share, status: "active", expectedRevision: null });
    const source = await runtime.state.sources.createSource(maya, share.workspaceId, {
      name: "Source", type: "git", connectorId: connector.id,
      configuration: { repository: resource.providerResourceId, branch: "main", directory: "", filePaths: [], extensions: [] }
    });
    const sync = await runtime.state.sources.syncSource(maya, share.workspaceId, source.id);
    if (!sync.job) throw new Error("Missing ingestion job");
    let checks = 0;
    let competing: Promise<unknown> | undefined;
    const execution = runtime.runIngestion(share.workspaceId, sync.job.id, async (state) => {
      const user = await state.authentication.authenticateMutation(session.token, session.csrfToken);
      if (++checks === 3) competing = runtime.run(() => runtime.state.sources.saveOrganisationShare(admin, connector.id,
        { ...share, status: "revoked", expectedRevision: 1 }));
      return { ...maya, principalId: user.id };
    });
    await expect(execution).rejects.toThrow();
    await competing;
    expect(await runtime.state.identity.ingestion.findOutput(share.workspaceId, sync.job.id)).toBeNull();
    expect(await runtime.state.identity.ingestion.findJob(share.workspaceId, sync.job.id)).toMatchObject({ status: "failed" });
  });

  it("prevents an in-flight ingestion from committing after policy restriction", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const session = await runtime.state.authentication.login("maya@example.test", demoPassword, "client", "request");
    const maya = { principalId: session.user.id, organisationId: demoOrganisation.id, requestId: "request" };
    const admin = { ...maya, principalId: "user-olivia" };
    const connector = await runtime.state.sources.createConnector(maya, "workspace-checkout",
      { name: "Git", provider: "github", configuration: { accountLabel: "synthetic" } });
    const source = await runtime.state.sources.createSource(maya, "workspace-checkout", {
      name: "Git source", type: "git", connectorId: connector.id,
      configuration: { repository: "demo/repo", branch: "main", directory: "", filePaths: [], extensions: [] }
    });
    const sync = await runtime.state.sources.syncSource(maya, "workspace-checkout", source.id);
    if (!sync.job) throw new Error("Missing ingestion job");
    let checks = 0;
    let competing: Promise<unknown> | undefined;
    const execution = runtime.runIngestion("workspace-checkout", sync.job.id, async (state) => {
      const user = await state.authentication.authenticateMutation(session.token, session.csrfToken);
      if (++checks === 3) competing = runtime.run(() => runtime.state.governance.updateConnectorPolicy(admin,
        { allowIndependentConnectors: false, expectedAllowIndependentConnectors: true }));
      return { ...maya, principalId: user.id };
    });
    await expect(execution).rejects.toThrow();
    await competing;
    expect(await runtime.state.identity.ingestion.findOutput("workspace-checkout", sync.job.id)).toBeNull();
    expect(await runtime.state.identity.ingestion.findJob("workspace-checkout", sync.job.id)).toMatchObject({ status: "failed" });
  });

  it("fences an in-flight refinement when independent connectors are blocked", async () => {
    let release!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const runtime = await createDemoRuntime({ clock, hasher, tokens, refineryWorkflow: async (transition) => {
      markStarted();
      await gate;
      return transition();
    } });
    const session = await runtime.state.authentication.login("maya@example.test", demoPassword, "client", "request");
    const maya = { principalId: session.user.id, organisationId: demoOrganisation.id, requestId: "request" };
    const admin = { ...maya, principalId: "user-olivia" };
    const authenticate = async (state: typeof runtime.state) => {
      const user = await state.authentication.authenticateMutation(session.token, session.csrfToken);
      return { ...maya, principalId: user.id };
    };
    const connector = await runtime.state.sources.createConnector(maya, "workspace-checkout",
      { name: "Git", provider: "github", configuration: { accountLabel: "synthetic" } });
    const source = await runtime.state.sources.createSource(maya, "workspace-checkout", {
      name: "Git source", type: "git", connectorId: connector.id,
      configuration: { repository: "demo/repo", branch: "main", directory: "", filePaths: [], extensions: [] }
    });
    const sync = await runtime.state.sources.syncSource(maya, "workspace-checkout", source.id);
    if (!sync.job) throw new Error("Missing ingestion job");
    await runtime.runIngestion("workspace-checkout", sync.job.id, authenticate);
    const execution = runtime.runRefinery("workspace-checkout", authenticate, (service, user) =>
      service.prepareCreate(user, "workspace-checkout", { ingestionJobId: sync.job!.id, title: "Test", objective: "architecture" }));
    await started;
    await runtime.run(() => runtime.state.governance.updateConnectorPolicy(admin,
      { allowIndependentConnectors: false, expectedAllowIndependentConnectors: true }));
    release();
    await expect(execution).rejects.toThrow();
    expect(await runtime.state.identity.refinery.list("workspace-checkout")).toEqual([]);
    expect(await runtime.state.identity.ingestion.findJob("workspace-checkout", sync.job.id)).toMatchObject({ status: "completed" });
    expect((await runtime.state.identity.audit.listByOrganisation(demoOrganisation.id)).some((event) =>
      event.action === "permission:deny" && event.metadata.reasonCode === "INDEPENDENT_CONNECTORS_DISABLED")).toBe(true);
    await runtime.reset();
    expect(await runtime.state.governance.connectorPolicy(admin)).toEqual({ allowIndependentConnectors: false });
  });

  it.each(["reset", "revoke", "permission", "expiry"] as const)("fences refinement when %s wins during execution", async (action) => {
    let release!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let now = clock.now();
    const runtime = await createDemoRuntime({ clock: { now: () => now }, hasher, tokens, refineryWorkflow: async (transition) => {
      markStarted();
      await gate;
      return transition();
    } });
    const session = await runtime.state.authentication.login("maya@example.test", demoPassword, "client", "request");
    const actor = { principalId: session.user.id, organisationId: demoOrganisation.id, requestId: "request" };
    const authenticate = async (state: typeof runtime.state) => {
      const user = await state.authentication.authenticateMutation(session.token, session.csrfToken);
      return { ...actor, principalId: user.id };
    };
    const source = await runtime.state.sources.createSource(actor, "workspace-checkout", {
      name: "Notes", type: "quick-notes", connectorId: null, configuration: { noteIds: ["note-checkout-retries"] }
    });
    const sync = await runtime.state.sources.syncSource(actor, "workspace-checkout", source.id);
    if (!sync.job) throw new Error("Missing ingestion job");
    await runtime.runIngestion("workspace-checkout", sync.job.id, authenticate);
    const execution = runtime.runRefinery("workspace-checkout", authenticate, (service, user) =>
      service.prepareCreate(user, "workspace-checkout", { ingestionJobId: sync.job!.id, title: "Test", objective: "architecture" }));
    await started;
    expect(await runtime.run(async () => "available", "workspace-checkout")).toBe("available");
    if (action === "reset") await runtime.run(() => runtime.reset());
    if (action === "revoke") await runtime.run(() => runtime.state.users.revokeSessions({ ...actor, principalId: "user-olivia" }, actor.principalId));
    if (action === "permission") await runtime.run(() => runtime.state.resourceGrants.add(actor, "workspace-checkout", {
      resourceType: "quick-note", resourceId: "note-checkout-retries", subjectType: "user", subjectId: actor.principalId,
      actions: ["knowledge:read"], effect: "deny", expiresAt: null
    }));
    if (action === "expiry") now = new Date("2026-01-03T00:00:00.000Z");
    release();
    await expect(execution).rejects.toThrow();
    expect(await runtime.state.identity.refinery.list("workspace-checkout")).toEqual([]);
  });

  it("does not commit an answer after its session is cancelled", async () => {
    let release!: () => void;
    let markStarted!: () => void;
    let block = false;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const runtime = await createDemoRuntime({ clock, hasher, tokens, refineryWorkflow: async (transition) => {
      if (block) { markStarted(); await gate; }
      return transition();
    } });
    const session = await runtime.state.authentication.login("maya@example.test", demoPassword, "client", "request");
    const actor = { principalId: session.user.id, organisationId: demoOrganisation.id, requestId: "request" };
    const authenticate = async (state: typeof runtime.state) => {
      const user = await state.authentication.authenticateMutation(session.token, session.csrfToken);
      return { ...actor, principalId: user.id };
    };
    const source = await runtime.state.sources.createSource(actor, "workspace-checkout", {
      name: "Notes", type: "quick-notes", connectorId: null, configuration: { noteIds: ["note-checkout-retries"] }
    });
    const sync = await runtime.state.sources.syncSource(actor, "workspace-checkout", source.id);
    if (!sync.job) throw new Error("Missing ingestion job");
    await runtime.runIngestion("workspace-checkout", sync.job.id, authenticate);
    const created = await runtime.runRefinery("workspace-checkout", authenticate, (service, user) =>
      service.prepareCreate(user, "workspace-checkout", { ingestionJobId: sync.job!.id, title: "Test", objective: "architecture" }));
    block = true;
    const answer = runtime.runRefinery("workspace-checkout", authenticate, (service, user) =>
      service.prepareAnswer(user, "workspace-checkout", created.session.id,
        { questionId: created.session.questions[0]!.id, text: "Additional context", expectedVersion: created.version }));
    await started;
    await runtime.run(() => runtime.state.refinery.cancel(actor, "workspace-checkout", created.session.id, created.version), "workspace-checkout");
    release();
    await expect(answer).rejects.toThrow("Refinement session or access changed");
    expect(await runtime.state.refinery.get(actor, "workspace-checkout", created.session.id))
      .toMatchObject({ session: { status: "cancelled", answers: [] } });
  });

  it.each(["cancel", "revoke", "permission", "reset"] as const)("fences ingestion when %s wins during extraction", async (action) => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const session = await runtime.state.authentication.login("maya@example.test", demoPassword, "client", "request");
    const actor = { principalId: session.user.id, organisationId: demoOrganisation.id, requestId: "request" };
    const source = await runtime.state.sources.createSource(actor, "workspace-checkout", {
      name: "Notes", type: "quick-notes", connectorId: null, configuration: { noteIds: ["note-checkout-retries"] }
    });
    const sync = await runtime.state.sources.syncSource(actor, "workspace-checkout", source.id);
    if (!sync.job) throw new Error("Missing ingestion job");
    const id = sync.job.id;
    let checks = 0;
    let competing: Promise<unknown> | undefined;
    const execution = runtime.runIngestion("workspace-checkout", id, async (state) => {
      const user = await state.authentication.authenticateMutation(session.token, session.csrfToken);
      checks++;
      if (checks === 3) {
        competing = action === "cancel"
          ? runtime.run(() => runtime.state.ingestion.cancel(actor, "workspace-checkout", id), "workspace-checkout")
          : action === "revoke"
            ? runtime.run(() => runtime.state.users.revokeSessions({ ...actor, principalId: "user-olivia" }, actor.principalId))
            : action === "permission"
              ? runtime.run(() => runtime.state.resourceGrants.add(actor, "workspace-checkout", {
                resourceType: "quick-note", resourceId: "note-checkout-retries", subjectType: "user", subjectId: actor.principalId,
                actions: ["knowledge:read"], effect: "deny", expiresAt: null
              }))
            : runtime.run(() => runtime.reset());
      }
      return { ...actor, principalId: user.id };
    });
    if (action === "cancel") {
      expect(await execution).toMatchObject({ status: "cancelled" });
      expect(await runtime.state.identity.ingestion.findOutput("workspace-checkout", id)).toBeNull();
    } else {
      await expect(execution).rejects.toThrow();
      expect(await runtime.state.identity.ingestion.findOutput("workspace-checkout", id)).toBeNull();
      if (action === "revoke" || action === "permission") expect(await runtime.state.identity.ingestion.findJob("workspace-checkout", id))
        .toMatchObject({ status: "failed" });
    }
    await competing;
  });

  it("runs distinct workspaces concurrently while preserving per-workspace order", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const events: string[] = [];
    let release!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const first = runtime.run(async () => {
      events.push("first start");
      markStarted();
      await gate;
      events.push("first end");
    }, "workspace-a");
    await started;
    const same = runtime.run(async () => { events.push("same workspace"); }, "workspace-a");
    const other = runtime.run(async () => { events.push("other workspace"); }, "workspace-b");
    await other;
    expect(events).toEqual(["first start", "other workspace"]);
    release();
    await Promise.all([first, same]);
    expect(events).toEqual(["first start", "other workspace", "first end", "same workspace"]);
  });

  it("drains workspace work before reset and prevents new requests using old sessions", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const session = await runtime.state.authentication.login("olivia@example.test", demoPassword, "client", "request");
    const previousState = runtime.state;
    const events: string[] = [];
    let release!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const first = runtime.run(async () => { markStarted(); await gate; events.push("workspace done"); }, "workspace-a");
    await started;
    const reset = runtime.run(async () => { events.push("reset"); await runtime.reset(); });
    const after = runtime.run(async () => {
      events.push("after reset");
      expect(runtime.state).not.toBe(previousState);
      await expect(runtime.state.authentication.authenticate(session.token)).rejects.toThrow("Invalid credentials or session");
    }, "workspace-b");
    await Promise.resolve();
    expect(events).toEqual([]);
    release();
    await Promise.all([first, reset, after]);
    expect(events).toEqual(["workspace done", "reset", "after reset"]);
  });

  it("orders session revocation between protected operations in different workspaces", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const session = await runtime.state.authentication.login("jordan@example.test", demoPassword, "client", "request");
    const actor = { principalId: "user-olivia", organisationId: demoOrganisation.id, requestId: "request" };
    let release!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const first = runtime.run(async () => {
      await runtime.state.authentication.authenticate(session.token);
      markStarted();
      await gate;
    }, "workspace-platform");
    await started;
    const revoke = runtime.run(() => runtime.state.users.revokeSessions(actor, session.user.id));
    const after = runtime.run(() => runtime.state.authentication.authenticate(session.token), "workspace-checkout");
    release();
    await first;
    await revoke;
    await expect(after).rejects.toThrow("Invalid credentials or session");
  });

  it("releases both workspace and exclusive queues after failures", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const first = runtime.run(async () => { throw new Error("workspace failure"); }, "workspace-a");
    const exclusive = runtime.run(async () => { throw new Error("exclusive failure"); });
    const next = runtime.run(async () => "continued", "workspace-a");
    await expect(first).rejects.toThrow("workspace failure");
    await expect(exclusive).rejects.toThrow("exclusive failure");
    await expect(next).resolves.toBe("continued");
  });

  it("validates and seeds scoped memberships and an explicit resource denial", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const session = await runtime.state.authentication.login("taylor@example.test", demoPassword, "client", "request");
    expect(session.user.id).toBe("user-taylor");
    expect(await runtime.state.authorisation.evaluate({
      principalId: session.user.id, organisationId: session.user.organisationId, workspaceId: "workspace-platform",
      action: "agent:read", resource: { id: "agent-lambda-investigator", workspaceId: "workspace-platform", type: "agent" },
      requestId: "request"
    })).toMatchObject({ allowed: false, reasonCode: "EXPLICIT_DENY" });
    expect(await runtime.state.workspaces.list({
      principalId: session.user.id, organisationId: session.user.organisationId, requestId: "request"
    })).toHaveLength(1);
  });

  it("resets mutable state and revokes sessions by replacing the in-memory state", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const login = await runtime.state.authentication.login("olivia@example.test", demoPassword, "client", "request");
    await runtime.state.workspaces.create({
      principalId: login.user.id, organisationId: login.user.organisationId, requestId: "request"
    }, { name: "Temporary workspace", description: "", type: "agent" });
    expect(await runtime.state.identity.workspaces.listByOrganisation(login.user.organisationId)).toHaveLength(6);
    await runtime.reset();
    expect(await runtime.state.identity.workspaces.listByOrganisation(login.user.organisationId)).toHaveLength(5);
    await expect(runtime.state.authentication.authenticate(login.token)).rejects.toThrow("Invalid credentials or session");
  });

  it("validates and isolates seeded knowledge drafts across resets and workspaces", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const knowledge = runtime.state.identity.knowledge;
    const collections = await knowledge.listCollections("workspace-checkout");
    const documents = await knowledge.listDocuments("workspace-checkout");
    expect(collections).toHaveLength(1);
    expect(documents).toHaveLength(1);
    const collection = collections[0];
    const document = documents[0];
    if (!collection || !document) throw new Error("Missing knowledge fixtures");
    const revisions = await knowledge.listRevisions("workspace-checkout", document.id);
    const revision = revisions[0];
    if (!revision) throw new Error("Missing knowledge revision fixture");
    expect(document).toMatchObject({
      collectionId: collection.id, status: "draft", currentDraftRevisionId: revision.id,
      publishedRevisionId: null, searchableRevisionId: null
    });
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(revision.markdown));
    expect(Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")).toBe(revision.contentHash);
    collection.tags.push("mutated");
    revision.provenance.push({ type: "inferred", referenceId: "mutated" });
    expect((await knowledge.findCollection("workspace-checkout", collection.id))?.tags).not.toContain("mutated");
    expect((await knowledge.listRevisions("workspace-checkout", document.id))[0]?.provenance).toEqual([]);
    expect(await knowledge.findDocument("workspace-engineering", document.id)).toBeNull();
    expect(await knowledge.listRevisions("workspace-engineering", document.id)).toEqual([]);
    await runtime.load("new-organisation");
    expect(await runtime.state.identity.knowledge.listCollections("workspace-checkout")).toEqual([]);
    await runtime.load("healthy");
    expect(await runtime.state.identity.knowledge.listDocuments("workspace-checkout")).toHaveLength(1);
  });

  it("loads each documented scenario and restores its fixture state", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const scenarioIds = new Set(demoScenarios.map((scenario) => scenario.id));
    expect(scenarioIds.size).toBe(11);
    expect(scenarioIds.has("jira-follow-up")).toBe(true);
    for (const scenario of demoScenarios) {
      await runtime.load(scenario.id);
      expect(runtime.scenario).toBe(scenario.id);
      const owner = await runtime.state.authentication.login("olivia@example.test", demoPassword, "client", "request");
      const workspaces = await runtime.state.identity.workspaces.listByOrganisation(owner.user.organisationId);
      expect(workspaces).toHaveLength(scenario.id === "new-organisation" ? 0 : 5);
      if (scenario.id !== "new-organisation") {
        await expect(runtime.state.authentication.login("suspended@example.test", demoPassword, "suspended", "request"))
          .rejects.toThrow("Invalid credentials or session");
        const temporary = await runtime.state.authentication.login("temporary@example.test", demoPassword, "temporary", "request");
        expect(temporary.user.mustChangePassword).toBe(true);
        const actor = { principalId: "user-taylor", organisationId: owner.user.organisationId, requestId: "request" };
        expect(await runtime.state.authorisation.evaluate({ ...actor, workspaceId: "workspace-platform", action: "agent:read",
          resource: { id: "agent-lambda-investigator", workspaceId: "workspace-platform", type: "agent" } }))
          .toMatchObject({ allowed: false, reasonCode: "EXPLICIT_DENY" });
        expect(await runtime.state.authorisation.evaluate({ ...actor, workspaceId: "workspace-restricted", action: "agent:read",
          resource: { id: "agent-restricted-auditor", workspaceId: "workspace-restricted", type: "agent" } }))
          .toMatchObject({ allowed: false, reasonCode: "NOT_A_MEMBER" });
      }
      await runtime.reset();
      expect(runtime.scenario).toBe(scenario.id);
      await expect(runtime.state.authentication.authenticate(owner.token)).rejects.toThrow("Invalid credentials or session");
    }
  });

  it("preserves owner credentials, ownership changes and audit events through demo reset", async () => {
    const user = demoUsers[0];
    if (!user) throw new Error("Missing demo owner fixture");
    const runtime = await createDemoRuntime({
      clock, hasher, tokens, bootstrapOwner: {
        user, credential: {
          userId: user.id, passwordHash: await hasher.hash(demoPassword),
          passwordChangedAt: user.createdAt, credentialVersion: 1
        }
      }
    });
    const login = await runtime.state.authentication.login(user.email, demoPassword, "client", "request");
    await runtime.state.authentication.changePassword(login.token, login.csrfToken, demoPassword, "synthetic-new-password", "request");
    const actor = { principalId: user.id, organisationId: user.organisationId, requestId: "request" };
    await runtime.state.users.update(actor, user.id, { displayName: "Changed" });
    await expect(runtime.state.users.update(actor, user.id, { status: "disabled" })).rejects.toThrow("final active");
    await runtime.state.users.update(actor, "user-alex", { organisationRole: "organisation-owner" });
    const alex = { ...actor, principalId: "user-alex" };
    await runtime.state.users.update(alex, user.id, { organisationRole: "organisation-member" });
    await runtime.reset();
    await expect(runtime.state.authentication.login(user.email, demoPassword, "client", "request")).rejects.toThrow("Invalid credentials or session");
    const restored = await runtime.state.authentication.login(user.email, "synthetic-new-password", "client", "request");
    expect(restored.user).toMatchObject({ displayName: "Changed", organisationRole: "organisation-member" });
    expect((await runtime.state.identity.accounts.findById("user-alex"))?.user.organisationRole).toBe("organisation-owner");
    expect((await runtime.state.identity.audit.listByOrganisation(user.organisationId)).filter((event) => event.id.startsWith("owner-audit-")))
      .toHaveLength(3);
    await runtime.load("new-organisation");
    expect((await runtime.state.identity.accounts.findById("user-alex"))?.user.organisationRole).toBe("organisation-owner");
  });

  it("rejects competing final-owner removals and leaves state unchanged on persistence failure", async () => {
    const user = demoUsers[0];
    if (!user) throw new Error("Missing demo owner fixture");
    let snapshot: DurableIdentityState = {
      organisation: demoOrganisation, accounts: [{
        user, credential: { userId: user.id, passwordHash: await hasher.hash(demoPassword), passwordChangedAt: user.createdAt, credentialVersion: 1 }
      }], ownershipAudit: []
    };
    let fail = false;
    const identities: DurableIdentityRepository = {
      load: async () => structuredClone(snapshot),
      save: async (next) => {
        if (fail) throw new Error("Injected persistence failure");
        snapshot = structuredClone(next);
      }
    };
    let now = "2026-01-02T00:00:00.000Z";
    const runtime = await createDemoRuntime({ clock: { now: () => new Date(now) }, hasher, tokens, identities });
    const olivia = { principalId: user.id, organisationId: user.organisationId, requestId: "request" };
    const ephemeral = {
      user: { ...user, id: "user-ephemeral-owner", email: "ephemeral-owner@example.test" },
      credential: { userId: "user-ephemeral-owner", passwordHash: await hasher.hash(demoPassword), passwordChangedAt: user.createdAt, credentialVersion: 1 }
    };
    await runtime.state.identity.accounts.create(ephemeral);
    await expect(runtime.state.users.update(olivia, user.id, { status: "suspended" })).rejects.toThrow("durable organisation owner");
    const session = await runtime.state.authentication.login(user.email, demoPassword, "client", "request");
    fail = true;
    now = "2026-01-02T00:01:00.000Z";
    await expect(runtime.state.authentication.login(user.email, demoPassword, "client", "request", session.token))
      .rejects.toThrow("Injected persistence failure");
    expect((await runtime.state.identity.accounts.findById(user.id))?.user.lastLoginAt).toBe("2026-01-02T00:00:00.000Z");
    expect(snapshot.accounts[0]?.user.lastLoginAt).toBe("2026-01-02T00:00:00.000Z");
    await expect(runtime.state.authentication.changePassword(session.token, session.csrfToken, demoPassword, "new-synthetic-password", "request"))
      .rejects.toThrow("Injected persistence failure");
    await expect(runtime.state.authentication.authenticate(session.token)).resolves.toMatchObject({ id: user.id });
    expect(snapshot.accounts[0]?.credential.credentialVersion).toBe(1);
    await expect(runtime.state.users.update(olivia, "user-alex", { organisationRole: "organisation-owner" }))
      .rejects.toThrow("Injected persistence failure");
    await expect(runtime.state.governance.updateConnectorPolicy(olivia,
      { allowIndependentConnectors: false, expectedAllowIndependentConnectors: true }))
      .rejects.toThrow("Injected persistence failure");
    expect(await runtime.state.governance.connectorPolicy(olivia)).toEqual({ allowIndependentConnectors: true });
    expect(snapshot.organisation.connectorPolicy.allowIndependentConnectors).toBe(true);
    expect((await runtime.state.identity.accounts.findById("user-alex"))?.user.organisationRole).toBe("organisation-member");
    expect(snapshot.accounts).toHaveLength(1);
    fail = false;
    await runtime.state.users.update(olivia, "user-alex", { organisationRole: "organisation-owner" });
    const alex = { ...olivia, principalId: "user-alex" };
    const outcomes = await Promise.allSettled([
      runtime.state.users.update(olivia, user.id, { organisationRole: "organisation-member" }),
      runtime.state.users.update(alex, "user-alex", { organisationRole: "organisation-member" })
    ]);
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(snapshot.accounts.filter(({ user: account }) => account.organisationRole === "organisation-owner" &&
      account.status === "active" && !account.mustChangePassword)).toHaveLength(1);
  });

  it("does not reuse a persisted provisioned user ID after reset", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const actor = { principalId: "user-olivia", organisationId: demoOrganisation.id, requestId: "request" };
    const first = await runtime.state.workspaces.addMember(actor, "workspace-platform", "first@example.test", "viewer");
    await runtime.state.users.update(actor, first.user.id, { organisationRole: "organisation-owner" });
    await runtime.reset();
    const second = await runtime.state.workspaces.addMember(actor, "workspace-platform", "second@example.test", "viewer");
    expect(second.user.id).not.toBe(first.user.id);
    expect((await runtime.state.identity.accounts.findById(first.user.id))?.user.email).toBe("first@example.test");
  });

  it("restores fixture workspaces with a usable owner when a persistent fixture owner is suspended", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const actor = { principalId: "user-olivia", organisationId: demoOrganisation.id, requestId: "request" };
    await runtime.state.users.update(actor, "user-daniel", { organisationRole: "organisation-owner" });
    for (const workspace of ["workspace-platform", "workspace-cloud", "workspace-restricted"]) {
      await runtime.state.workspaces.addMember(actor, workspace, "olivia@example.test", "owner");
    }
    await runtime.state.users.update(actor, "user-daniel", { status: "suspended" });
    await runtime.reset();
    for (const workspace of ["workspace-platform", "workspace-cloud", "workspace-restricted"]) {
      expect((await runtime.state.identity.workspaces.findById(workspace))?.createdBy).toBe("user-olivia");
      expect(await runtime.state.identity.memberships.findByWorkspaceAndUser(workspace, "user-olivia"))
        .toMatchObject({ role: "owner", status: "active" });
    }
    expect((await runtime.state.identity.accounts.findById("user-daniel"))?.user.status).toBe("suspended");
  });
});

describe("browser demo cryptography", () => {
  it("hashes synthetic passwords with distinct salts and verifies opaque token hashes", async () => {
    const passwordHasher = new BrowserDemoPasswordHasher();
    const first = await passwordHasher.hash(demoPassword);
    const second = await passwordHasher.hash(demoPassword);
    expect(first).not.toBe(second);
    expect(first).not.toContain(demoPassword);
    expect(await passwordHasher.verify(demoPassword, first)).toBe(true);
    expect(await passwordHasher.verify("not-the-password", first)).toBe(false);
    expect(await passwordHasher.verify(demoPassword, "invalid")).toBe(false);
    const provider = new BrowserDemoTokenProvider();
    const token = await provider.issue();
    expect(token.tokenHash).not.toBe(token.token);
    expect(await provider.verify(token.token, token.tokenHash)).toBe(true);
    expect(await provider.verify("forged", token.tokenHash)).toBe(false);
  });
});
