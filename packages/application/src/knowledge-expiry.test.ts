import { describe, expect, it } from "vitest";
import { InMemoryPlatformStore, SequentialIdGenerator } from "@agentcontext/adapters-mock";
import type { AuditEvent, KnowledgeCollection, KnowledgeDocument, ResourceGrant } from "@agentcontext/domain";
import type { KnowledgeTransactions } from "@agentcontext/ports";
import { AuditService } from "./audit";
import { AuthorisationDeniedError, PolicyAuthorisationService } from "./authorisation";
import { KnowledgeService } from "./knowledge";
import { PlatformConflictError } from "./workspaces";

const start = Date.parse("2026-01-01T00:00:00.000Z");
const expires = new Date(start + 1000).toISOString();
const timestamp = new Date(start).toISOString();
class BlockingStore extends InMemoryPlatformStore {
  hold(gate: Promise<void>): Promise<void> { return this.state.write(() => gate); }
}

async function setup(role: "owner" | "editor" | "viewer", grants: ResourceGrant[]) {
  const store = new BlockingStore();
  let time = start;
  const clock = { now: () => new Date(time) };
  const actor = { principalId: "user", organisationId: "org", requestId: "request" };
  const event = (id: string): AuditEvent => ({
    id, organisationId: "org", workspaceId: "workspace", actorId: "user", action: "demo:seed", resourceType: "workspace",
    resourceId: id, outcome: "success", requestId: id, timestamp, metadata: {}
  });
  await store.seedOrganisation({ id: "org", name: "Org", slug: "org", status: "active", connectorPolicy: { allowIndependentConnectors: true }, publicationPolicy: { requireIndependentReview: false }, createdAt: timestamp, updatedAt: timestamp });
  await store.accounts.create({
    user: { id: "user", organisationId: "org", organisationRole: "organisation-member", email: "user@example.test",
      displayName: "User", status: "active", mustChangePassword: false, createdAt: timestamp, updatedAt: timestamp, lastLoginAt: null },
    credential: { userId: "user", passwordHash: "synthetic", passwordChangedAt: timestamp, credentialVersion: 1 }
  });
  await store.createWorkspace({
    id: "workspace", organisationId: "org", name: "Workspace", description: "", type: "knowledge", connectorAccessMode: "managed", publicationPolicy: "require-independent-reviewer", status: "active",
    createdBy: "user", createdAt: timestamp, updatedAt: timestamp
  }, {
    id: "member", workspaceId: "workspace", userId: "user", role: "owner", status: "active",
    createdBy: "user", createdAt: timestamp, updatedAt: timestamp
  }, [event("workspace")], null);
  if (role !== "owner") {
    await store.accounts.create({
      user: { id: "owner", organisationId: "org", organisationRole: "organisation-member", email: "owner@example.test",
        displayName: "Owner", status: "active", mustChangePassword: false, createdAt: timestamp, updatedAt: timestamp, lastLoginAt: null },
      credential: { userId: "owner", passwordHash: "synthetic", passwordChangedAt: timestamp, credentialVersion: 1 }
    });
    await store.addMember({ id: "owner-member", workspaceId: "workspace", userId: "owner", role: "owner", status: "active",
      createdBy: "user", createdAt: timestamp, updatedAt: timestamp }, null, [event("owner")], null);
    await store.changeMemberRole("workspace", "member", role, clock.now(), event("role"), null);
  }
  const collection: KnowledgeCollection = { id: "collection", organisationId: "org", workspaceId: "workspace",
    name: "Collection", description: "", tags: [], status: "active", reviewIntervalDays: null, createdBy: "user", createdAt: timestamp, updatedAt: timestamp };
  const document: KnowledgeDocument = { id: "document", organisationId: "org", workspaceId: "workspace", collectionId: "collection",
    title: "Document", slug: "document", description: "", tags: [], status: "draft", currentDraftRevisionId: "revision",
    publishedRevisionId: null, searchableRevisionId: null, sourceNote: null, refinerySource: null, archivedAt: null,
    createdBy: "user", createdAt: timestamp, updatedAt: timestamp };
  await store.seedCollection(collection);
  await store.seedDraftDocument(document, { id: "revision", documentId: "document", workspaceId: "workspace",
    revisionNumber: 1, parentRevisionId: null, markdown: "draft",
    contentHash: "7743ce348d9284d677a185f33295b92266cc435a5b5f775029b300066d26693a",
    changeSummary: "", provenance: [], createdBy: "user", createdAt: timestamp });
  for (const grant of grants) expect(await store.addGrant(grant, event(`audit-${grant.id}`), null)).toBe("created");
  const audit = new AuditService(store.audit, clock, new SequentialIdGenerator());
  const authorisation = new PolicyAuthorisationService({ accounts: store.accounts, organisations: store.organisations,
    workspaces: store.workspaces, memberships: store.memberships, grants: store.grants, sources: store.sources, access: store.access, clock, audit });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  let promotionGate: Promise<void> | undefined;
  const transactions: KnowledgeTransactions = {
    createQuickNote: (...args) => store.createQuickNote(...args),
    updateQuickNote: (...args) => store.updateQuickNote(...args),
    createCollection: (...args) => { markStarted(); return store.createCollection(...args); },
    createDocumentDraft: async (...args) => {
      markStarted();
      if (promotionGate && args[5]) await promotionGate;
      return store.createDocumentDraft(...args);
    },
    updateCollection: (...args) => { markStarted(); return store.updateCollection(...args); },
    saveDocument: (...args) => { markStarted(); return store.saveDocument(...args); },
    archiveDocument: (...args) => { markStarted(); return store.archiveDocument(...args); }
  };
  const service = new KnowledgeService({ reader: store.knowledge, transactions, authorisation, clock, ids: new SequentialIdGenerator(), audit,
    provenance: { filterDocumentProvenance: async (_actor, _workspaceId, documents) => ({
      documents, accessRevision: await store.access.current(), validUntil: null
    }) } });
  return { store, actor, service, authorisation, started, setTime: (next: number) => { time = next; },
    pausePromotion: (gate: Promise<void>) => { promotionGate = gate; } };
}

function grant(id: string, action: "knowledge:update" | "knowledge:delete", effect: "allow" | "deny" = "allow"): ResourceGrant {
  return { id, workspaceId: "workspace", resourceType: "knowledge-collection", resourceId: "collection",
    subjectType: "user", subjectId: "user", actions: [action], effect, createdBy: "user", createdAt: timestamp, expiresAt: expires };
}

describe("knowledge grant expiry at commit", () => {
  it.each(["update collection", "archive collection", "save document", "archive document"] as const)(
    "rejects %s after its allow expires while the transaction waits", async (operation) => {
      const action = operation.startsWith("archive") ? "knowledge:delete" : "knowledge:update";
      const { store, actor, service, started, setTime } = await setup("viewer", [grant("allow", action)]);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const held = store.hold(gate);
      const beforeAudit = await store.audit.listByOrganisation("org");
      const pending = operation === "update collection" ? service.updateCollection(actor, "workspace", "collection", {
        name: "Changed", description: "", tags: [], reviewIntervalDays: null
      }) : operation === "archive collection" ? service.archiveCollection(actor, "workspace", "collection")
        : operation === "save document" ? service.saveDocument(actor, "workspace", "document", {
          title: "Document", slug: "document", description: "", tags: [], markdown: "draft",
          changeSummary: "", expectedRevisionId: "revision"
        }) : service.archiveDocument(actor, "workspace", "document", "revision");
      await started;
      setTime(start + 1000);
      release();
      await held;
      await expect(pending).rejects.toBeInstanceOf(PlatformConflictError);
      expect(await store.knowledge.findCollection("workspace", "collection")).toMatchObject({ name: "Collection", status: "active" });
      expect(await store.knowledge.findDocument("workspace", "document")).toMatchObject({ status: "draft", currentDraftRevisionId: "revision" });
      expect(await store.knowledge.listRevisions("workspace", "document")).toHaveLength(1);
      expect(await store.audit.listByOrganisation("org")).toEqual(beforeAudit);
    });

  it("does not expire an editor's role-baseline access when an additional allow expires", async () => {
    const { store, actor, service, started, setTime } = await setup("editor", [grant("allow", "knowledge:update")]);
    let release!: () => void;
    const held = store.hold(new Promise<void>((resolve) => { release = resolve; }));
    const pending = service.updateCollection(actor, "workspace", "collection", { name: "Changed", description: "", tags: [], reviewIntervalDays: null });
    await started;
    setTime(start + 1000);
    release();
    await held;
    await expect(pending).resolves.toMatchObject({ name: "Changed" });
  });

  it("allows document creation from role access even if a redundant collection allow expires in the queue", async () => {
    const { store, actor, service, started, setTime } = await setup("editor", [grant("allow", "knowledge:update")]);
    let release!: () => void;
    const held = store.hold(new Promise<void>((resolve) => { release = resolve; }));
    const pending = service.createDocument(actor, "workspace", { collectionId: "collection", title: "New",
      slug: "new", description: "", tags: [], markdown: "draft", changeSummary: "" });
    await started;
    setTime(start + 1000);
    release();
    await held;
    await expect(pending).resolves.toMatchObject({ title: "New" });
  });

  it("retains grant-only access while another matching allow remains unexpired", async () => {
    const later = { ...grant("later", "knowledge:update"), subjectType: "workspace-role" as const, subjectId: "viewer",
      expiresAt: new Date(start + 2000).toISOString() };
    const { store, actor, service, started, setTime } = await setup("viewer", [grant("early", "knowledge:update"), later]);
    let release!: () => void;
    const held = store.hold(new Promise<void>((resolve) => { release = resolve; }));
    const pending = service.updateCollection(actor, "workspace", "collection", { name: "Changed", description: "", tags: [], reviewIntervalDays: null });
    await started;
    setTime(start + 1000);
    release();
    await held;
    await expect(pending).resolves.toMatchObject({ name: "Changed" });
  });

  it("fails closed if the injected clock moves backwards after the decision", async () => {
    const { store, actor, service, started, setTime } = await setup("editor", []);
    let release!: () => void;
    const held = store.hold(new Promise<void>((resolve) => { release = resolve; }));
    const pending = service.updateCollection(actor, "workspace", "collection", { name: "Changed", description: "", tags: [], reviewIntervalDays: null });
    await started;
    setTime(start - 1);
    release();
    await held;
    await expect(pending).rejects.toBeInstanceOf(PlatformConflictError);
  });

  it("keeps explicit deny ahead of both role and grant allowances", async () => {
    const { service, actor } = await setup("editor", [grant("allow", "knowledge:update"), grant("deny", "knowledge:update", "deny")]);
    await expect(service.updateCollection(actor, "workspace", "collection", { name: "Changed", description: "", tags: [], reviewIntervalDays: null }))
      .rejects.toBeInstanceOf(AuthorisationDeniedError);
  });

  it.each(["note changed", "access changed"] as const)(
    "rejects promotion atomically when %s before commit", async (change) => {
      const { store, actor, service, started, pausePromotion } = await setup("editor", []);
      const note = await service.createQuickNote(actor, "workspace", { title: "Note", content: "Original", tags: [] });
      let release!: () => void;
      pausePromotion(new Promise<void>((resolve) => { release = resolve; }));
      const pending = service.promoteQuickNote(actor, "workspace", note.id, {
        collectionId: "collection", slug: "promoted", expectedVersion: note.version
      });
      await started;
      if (change === "note changed") {
        await service.updateQuickNote(actor, "workspace", note.id, {
          title: note.title, content: "Changed", tags: [], expectedVersion: note.version
        });
      } else {
        const deny: ResourceGrant = { ...grant("source-deny", "knowledge:update", "deny"),
          resourceType: "quick-note", resourceId: note.id, actions: ["knowledge:read"], expiresAt: null };
        const audit: AuditEvent = { id: "deny-audit", organisationId: "org", workspaceId: "workspace", actorId: "user",
          action: "resource-grant:add", resourceType: "resource-grant", resourceId: deny.id, outcome: "success",
          requestId: "request", timestamp, metadata: {} };
        expect(await store.addGrant(deny, audit, null)).toBe("created");
      }
      const beforeAudit = await store.audit.listByOrganisation("org");
      release();
      await expect(pending).rejects.toBeInstanceOf(PlatformConflictError);
      expect(await store.knowledge.listDocuments("workspace")).toHaveLength(1);
      expect(await store.audit.listByOrganisation("org")).toEqual(beforeAudit);
    });
});
