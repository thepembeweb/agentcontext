import { ScriptedModelAdapter } from "@agentcontext/adapters-mock";
import { describe, expect, it, vi } from "vitest";
import { fixture, investigator, latch, owner, workspace } from "./graph-test-fixture";
import { alex, incident, privateDraft, proposal, question, type F } from "./management-test-fixture";

const checkout = "workspace-checkout";
const reviewer = { ...owner, principalId: "user-maya" };
const deadline = Date.UTC(2026, 0, 1) + 50;
const shared = "investigate-lambda-latency";
const start = (f: F, profileId = investigator) =>
  f.state.executionService.create(owner, workspace, { agentProfileId: profileId, investigation: incident });
function denySkill(f: F, id: string) {
  return f.state.resourceGrants.add(owner, workspace, {
    resourceType: "skill",
    resourceId: id,
    actions: ["skill:read"],
    subjectType: "user",
    subjectId: owner.principalId,
    effect: "deny",
    expiresAt: null
  });
}
// The seeded roles grant skill:read directly. Exercise the IAM port's finite deadline
// without changing those role permissions solely for the test.
function limitedSkillProof(f: F, id: string) {
  const iam = f.state.authorisation,
    requireProof = iam.requireForWrite.bind(iam);
  vi.spyOn(iam, "requireForWrite").mockImplementation(async (request) => {
    const proof = await requireProof(request);
    return request.action === "skill:read" && request.resource?.id === id ? { ...proof, validUntil: deadline } : proof;
  });
}
async function refined(f: F) {
  const document = (await f.state.knowledge.listDocuments(reviewer, checkout)).find(
    (d) => d.slug === "journal-design-interview"
  )!;
  const p = await proposal(f, "knowledge");
  p.composition = {
    ...p.composition,
    knowledgeScopes: [{ type: "document", workspaceId: checkout, documentId: document.id }]
  };
  return { document, p };
}
async function editSource(f: F) {
  const source = (await f.state.sources.listSources(reviewer, checkout)).find((s) => s.name === "Journal design sources");
  if (source?.type !== "git") throw new Error("Missing bound git source");
  const revision = f.state.identity.currentAccessRevision();
  await f.state.sources.updateSource(reviewer, checkout, source.id, {
    name: source.name,
    type: source.type,
    connectorId: source.connectorId,
    configuration: { ...source.configuration, directory: "docs" }
  });
  expect(f.state.identity.currentAccessRevision()).toBe(revision);
}
describe("document binding authority", () => {
  it.each(["source selection", "publication archive", "source-note archive", "proof expiry"] as const)(
    "rolls back version, pointer and audit after %s at final commit",
    async (fault) => {
      const f = await fixture({ question }),
        m = f.state.management;
      const { document, p } = await refined(f);
      let withdraw: () => Promise<unknown>;
      if (fault === "source-note archive") {
        const note = await f.state.knowledge.createQuickNote(reviewer, checkout, {
          title: "Source note",
          content: "Reviewed text",
          tags: []
        });
        const doc = await f.state.knowledge.promoteQuickNote(reviewer, checkout, note.id, {
          collectionId: "collection-checkout",
          slug: "binding-source",
          expectedVersion: note.version
        });
        const review = await f.state.publication.submit(reviewer, checkout, doc.id, doc.currentDraftRevisionId!);
        const approved = await f.state.publication.approve(reviewer, checkout, review.id, review.version);
        await f.state.publication.publish(reviewer, checkout, review.id, approved.version);
        p.composition = {
          ...p.composition,
          knowledgeScopes: [{ type: "document", workspaceId: checkout, documentId: doc.id }]
        };
        withdraw = async () => {
          const current = (await f.state.knowledge.listQuickNotes(reviewer, checkout)).find((n) => n.id === note.id)!;
          return f.state.knowledge.archiveQuickNote(reviewer, checkout, note.id, current.version);
        };
      } else if (fault === "publication archive") {
        const publication = (await f.state.publication.history(reviewer, checkout, document.id)).find(
          (v) => v.revisionId === document.searchableRevisionId
        )!;
        withdraw = () => f.state.publication.archive(reviewer, checkout, document.id, publication.id);
      } else if (fault === "source selection") withdraw = () => editSource(f);
      else withdraw = async () => f.advance(50);
      const profile = await m.publish(owner, workspace, p);
      const events = async () =>
        (await f.state.identity.audit.listByOrganisation(owner.organisationId)).filter((e) => e.resourceId === profile.id);
      const before = await events();
      if (fault === "proof expiry") {
        const get = f.state.knowledge.citationReadProof.bind(f.state.knowledge);
        vi.spyOn(f.state.knowledge, "citationReadProof").mockImplementation(async (...args) => ({
          ...(await get(...args)),
          validUntil: deadline
        }));
      }
      const repo = f.state.compositionRepository,
        commit = repo.commitManagement.bind(repo);
      vi.spyOn(repo, "commitManagement").mockImplementationOnce(async (write) => {
        await withdraw();
        return commit(write);
      });
      await expect(
        m.publish(owner, workspace, {
          ...p,
          name: "Rejected change",
          profileId: profile.id,
          expectedRevision: 1,
          expectedVersionId: profile.currentVersionId
        })
      ).rejects.toThrow();
      expect(repo.history(profile.id).map((v) => v.id)).toEqual([profile.currentVersionId]);
      expect(await repo.findProfile(workspace, profile.id)).toMatchObject({
        name: p.name,
        currentVersionId: profile.currentVersionId
      });
      expect(await events()).toEqual(before);
      if (fault === "publication archive" || fault === "source-note archive") {
        expect((await m.detail(owner, workspace, profile.id)).versions[0]?.configuration).toBeNull();
        const selected = p.composition.knowledgeScopes[0];
        expect(selected?.type).toBe("document");
        expect((await m.bindings(owner, workspace)).filter((o) => o.searchable).map((o) => o.scope)).not.toContainEqual(
          selected
        );
      }
    }
  );
  it.each(["discovery", "detail"] as const)(
    "withholds protected %s metadata when source changes during disclosure",
    async (operation) => {
      const f = await fixture({ question }),
        { document, p } = await refined(f),
        m = f.state.management;
      const profile = await m.publish(owner, workspace, p);
      const get = f.state.knowledge.citationReadProof.bind(f.state.knowledge);
      vi.spyOn(f.state.knowledge, "citationReadProof").mockImplementation(async (...args) => {
        const proof = await get(...args);
        if (args[2] === document.id) await editSource(f);
        return proof;
      });
      await expect(
        operation === "discovery" ? m.bindings(owner, workspace) : m.detail(owner, workspace, profile.id)
      ).rejects.toThrow();
    }
  );
  it.each(["workspace", "collection"] as const)(
    "admits an authorised %s binding while retrieval filters restricted children",
    async (type) => {
      const f = await fixture({ question }),
        p = await proposal(f, "knowledge"),
        { document } = await refined(f);
      await f.state.resourceGrants.add(reviewer, checkout, {
        resourceId: document.id,
        resourceType: "knowledge-document",
        actions: ["knowledge:read"],
        subjectType: "user",
        subjectId: owner.principalId,
        effect: "deny",
        expiresAt: null
      });
      p.composition = {
        ...p.composition,
        knowledgeScopes: [
          type === "workspace"
            ? { type, workspaceId: checkout }
            : { type, workspaceId: checkout, collectionId: document.collectionId }
        ]
      };
      const profile = await f.state.management.publish(owner, workspace, p);
      expect((await f.state.management.detail(owner, workspace, profile.id)).effectiveReadiness.ready).toBe(true);
      const search = (actor: typeof owner) =>
        f.state.retrieval.search(actor, checkout, { query: "journal design", strategy: "lexical", topK: 20 });
      expect((await search(reviewer)).some((row) => row.documentId === document.id)).toBe(true);
      expect((await search(owner)).some((row) => row.documentId === document.id)).toBe(false);
    }
  );
});

describe("authority over pinned skill instructions", () => {
  it.each(["before preparation", "before creation", "expiry at creation"] as const)(
    "blocks shared skill access loss %s",
    async (fault) => {
      const f = await fixture({ investigation: incident }),
        repo = f.state.executionRepository,
        create = repo.create.bind(repo);
      if (fault === "before preparation") await denySkill(f, shared);
      else {
        if (fault === "expiry at creation") limitedSkillProof(f, shared);
        vi.spyOn(repo, "create").mockImplementationOnce(async (...args) => {
          if (fault === "before creation") await denySkill(f, shared);
          else f.advance(50);
          return create(...args);
        });
      }
      const history = () => f.state.executionService.list(owner, workspace);
      const before = await history();
      await expect(start(f)).rejects.toThrow();
      expect(await history()).toEqual(before);
    }
  );
  it.each(["profile", "selection"] as const)("rejects a start when the %s revision changes after pinning", async change => {
    const f = await fixture({ investigation: incident });
    const management = f.state.management;
    const profile = await management.publish(owner, workspace, await proposal(f, "investigator"));
    const skill = await management.saveSkill(owner, workspace, privateDraft);
    const catalog = f.state.compositionRepository;
    const version = (await catalog.findProfileVersion(profile.id, profile.currentVersionId!))!;
    const repo = f.state.executionRepository;
    const create = repo.create.bind(repo);
    vi.spyOn(repo, "create").mockImplementationOnce(async (...args) => {
      if (change === "profile") {
        expect(await catalog.appendVersion({ ...version, id: profile.id + "-next", version: 2 }, version.id)).toBe("updated");
      } else {
        await management.select(owner, workspace, profile.id, {
          expectedVersionId: version.id, expectedRevision: 0, skill: { id: skill.id, version: 1 }
        });
      }
      return create(...args);
    });
    await expect(start(f, profile.id)).rejects.toThrow();
    expect((await repo.listByWorkspace(workspace)).filter(e => e.agentProfileId === profile.id)).toEqual([]);
    const next = await start(f, profile.id);
    if (change === "profile") expect(next.compositionSnapshot.agentProfileVersionId).toBe(profile.id + "-next");
    else expect(next.compositionSnapshot.skills).toContainEqual({ id: skill.id, version: 1 });
  });
  it.each(["deny", "expiry"] as const)("stops provider issue with no incurred usage after %s", async (fault) => {
    let reached = false;
    const f = await fixture({
      investigation: incident,
      barrier: async (stage) => {
        if (stage !== "before-provider-issue" || reached) return;
        reached = true;
        if (fault === "deny") await denySkill(f, shared);
        else f.advance(50);
      }
    });
    if (fault === "expiry") limitedSkillProof(f, shared);
    const issued = vi.spyOn(ScriptedModelAdapter.prototype, "invoke");
    try {
      await f.process();
      expect(issued).not.toHaveBeenCalled();
    } finally {
      issued.mockRestore();
    }
    expect(reached).toBe(true);
    expect(await f.inspect()).toMatchObject({
      status: "failed",
      budget: { tokens: { consumed: 0 } },
      terminalOutcome: { code: "AUTHORIZATION_REVOKED" }
    });
    await expect(f.state.executionService.listCheckpoints(owner, workspace, f.record.id)).rejects.toThrow();
  });
  it("rechecks authority when a replacement worker claims a persisted execution", async () => {
    const reached = latch(),
      release = latch();
    const f = await fixture({
      investigation: incident,
      barrier: async (stage) => {
        if (stage === "before-provider-issue") {
          reached.open();
          await release.wait;
        }
      }
    });
    const work = f.process();
    try {
      await reached.wait;
      await denySkill(f, shared);
      f.expire();
      await f.replace();
    } finally {
      release.open();
      await work;
    }
    expect(await f.inspect()).toMatchObject({ status: "failed", budget: { tokens: { consumed: 0 } } });
    expect(f.requests).toHaveLength(1);
    expect((await f.history()).length).toBeGreaterThan(0);
    await expect(f.state.executionService.listCheckpoints(owner, workspace, f.record.id)).rejects.toThrow();
  });
  it("gates historical checkpoints and results independently of immutable execution and accounting", async () => {
    const f = await fixture({ investigation: incident, normalEntry: true });
    await f.process();
    const service = f.state.executionService;
    const before = await f.inspect(),
      value = await service.getResult(owner, workspace, f.record.id);
    expect((await service.listCheckpoints(owner, workspace, f.record.id)).length).toBeGreaterThan(0);
    const disclose=await service.observation(owner,workspace,f.record.id,undefined,()=>true);
    const deny = await denySkill(f, shared);
    expect(disclose).toThrow();
    await expect(service.question(owner,workspace,f.record.id,()=>true)).rejects.toThrow();
    await expect(service.getResult(owner, workspace, f.record.id)).rejects.toThrow();
    await expect(service.listCheckpoints(owner, workspace, f.record.id)).rejects.toThrow();
    expect(await f.inspect()).toEqual(before);
    await f.state.resourceGrants.remove(owner, workspace, deny.id);
    expect(await service.getResult(owner, workspace, f.record.id)).toEqual(value);
  });
  it("keeps legacy skill-derived model text off the ordinary execution metadata surface", async () => {
    const f = await fixture();
    const record = f.record;
    const previous = {
      ...record,
      status: "succeeded" as const,
      startedAt: record.createdAt,
      completedAt: record.createdAt,
      terminalOutcome: { status: "succeeded" as const, summary: "Sensitive historical skill output" },
      revision: 3,
      workerAttempts: 1
    };
    vi.spyOn(f.state.executionRepository, "findById").mockResolvedValue(previous);
    vi.spyOn(f.state.executionRepository, "listByWorkspace").mockResolvedValue([previous]);
    await denySkill(f, shared);
    expect((await f.state.executionService.get(owner, workspace, record.id)).terminalOutcome?.status).toBe("succeeded");
    expect(JSON.stringify(await f.state.executionService.list(owner, workspace))).not.toContain(
      "Sensitive historical skill output"
    );
    expect(previous.terminalOutcome.summary).toBe("Sensitive historical skill output");
  });
  it("uses exact authorised organisation, workspace and personal instructions together", async () => {
    const f = await fixture({ investigation: incident }),
      m = f.state.management;
    await f.process();
    const admin = { ...owner, principalId: "user-olivia" };
    await f.state.workspaces.addMember(owner, workspace, "olivia@example.test", "owner");
    const p = await proposal(f, "investigator");
    const org = await m.saveSkill(admin, workspace, {
      ...privateDraft,
      scope: "organisation",
      name: "Shared review",
      instructions: "Compare the original measurements."
    });
    const local = await m.saveSkill(owner, workspace, {
      ...privateDraft,
      scope: "workspace",
      name: "Workspace review",
      instructions: "Describe uncertainty."
    });
    const mine = await m.saveSkill(owner, workspace, privateDraft);
    p.composition = { ...p.composition, skills: [org, local].map(({ id, version }) => ({ id, version })) };
    const profile = await m.publish(owner, workspace, p);
    await m.select(owner, workspace, profile.id, {
      expectedVersionId: profile.currentVersionId!,
      expectedRevision: 0,
      skill: { id: mine.id, version: 1 }
    });
    const record = await start(f, profile.id);
    await m.saveSkill(owner, workspace, {
      ...privateDraft,
      scope: "workspace",
      skillId: local.id,
      expectedVersion: 1,
      instructions: "Newer instructions."
    });
    await f.process();
    const requests = f.requests.filter((r) => r.executionId === record.id);
    expect(requests.length).toBeGreaterThan(0);
    for (const skill of [org, local, mine]) {
      expect(record.compositionSnapshot.skills).toContainEqual({ id: skill.id, version: 1 });
      expect(requests[0]!.messages).toContainEqual({ role: "system", text: skill.instructions });
    }
    expect(JSON.stringify(requests[0]!.messages)).not.toContain("Newer instructions.");
    expect((await m.detail(alex, workspace, profile.id)).privateSelection).toBeNull();
  });
});

describe("effective personal readiness", () => {
  it("preserves an incompatible saved pin across publication and resolves it with revision-checked replacement or clearing", async () => {
    const f = await fixture({ investigation: incident }),
      m = f.state.management,
      base = await proposal(f, "investigator");
    const logs = { id: "lambda-logs", version: 1 },
      binding = base.composition.connectorBindings[0]!;
    const profile = await m.publish(owner, workspace, {
      ...base,
      composition: {
        ...base.composition,
        tools: [...base.composition.tools, { tool: logs, connectorId: binding.connectorId }],
        connectorBindings: [{ ...binding, requiredCapabilities: [...binding.requiredCapabilities, "cloudwatch:logs"] }]
      }
    });
    const mine = await m.saveSkill(owner, workspace, { ...privateDraft, tools: [logs] });
    const other = await m.saveSkill(owner, workspace, { ...privateDraft, name: "Independent review" });
    const ref = { id: mine.id, version: 1 };
    const detail = (actor = owner) => m.detail(actor, workspace, profile.id);
    expect((await detail()).effectiveReadiness).toMatchObject({ ready: true, selectionStatus: "none" });
    await m.select(owner, workspace, profile.id, {
      expectedVersionId: profile.currentVersionId!,
      expectedRevision: 0,
      skill: ref
    });
    expect((await detail()).effectiveReadiness).toMatchObject({ ready: true, selectionStatus: "compatible" });
    await start(f, profile.id);
    const updated = await m.publish(owner, workspace, {
      ...base,
      profileId: profile.id,
      expectedRevision: 1,
      expectedVersionId: profile.currentVersionId
    });
    expect(await detail()).toMatchObject({
      privateSelection: ref,
      selectionRevision: 1,
      readiness: { compositionValid: true },
      effectiveReadiness: { ready: false, selectionStatus: "incompatible" }
    });
    expect((await detail(alex)).effectiveReadiness).toMatchObject({ ready: true, selectionStatus: "none" });
    await expect(start(f, profile.id)).rejects.toThrow();
    const choose = (expectedRevision: number, skill: typeof ref | null) =>
      m.select(owner, workspace, profile.id, { expectedVersionId: updated.currentVersionId!, expectedRevision, skill });
    await expect(choose(0, { id: other.id, version: 1 })).rejects.toThrow();
    await choose(1, null);
    expect((await detail()).effectiveReadiness).toMatchObject({ ready: true, selectionStatus: "none" });
    await start(f, profile.id);
    await choose(2, { id: other.id, version: 1 });
    expect(await detail()).toMatchObject({
      selectionRevision: 3,
      effectiveReadiness: { ready: true, selectionStatus: "compatible" }
    });
  });
  it.each(["disabled", "denied"] as const)("requires explicit recovery of a %s saved skill", async (fault) => {
    const f = await fixture({ investigation: incident }),
      m = f.state.management,
      p = await proposal(f, "investigator");
    const profile = await m.publish(owner, workspace, p),
      skill = await m.saveSkill(owner, workspace, privateDraft);
    const choice = { expectedVersionId: profile.currentVersionId!, expectedRevision: 0, skill: { id: skill.id, version: 1 } };
    await m.select(owner, workspace, profile.id, choice);
    if (fault === "denied") await denySkill(f, skill.id);
    else await m.saveSkill(owner, workspace, { ...privateDraft, skillId: skill.id, expectedVersion: 1, status: "disabled" });
    const unavailable = await m.detail(owner, workspace, profile.id);
    expect(unavailable).toMatchObject({
      selectionRevision: 1,
      effectiveReadiness: { ready: false, selectionStatus: "unavailable" }
    });
    if (fault === "denied") expect(JSON.stringify(unavailable)).not.toContain(skill.id);
    await expect(start(f, profile.id)).rejects.toThrow();
    await m.select(owner, workspace, profile.id, { ...choice, expectedRevision: 1, skill: null });
    expect((await m.detail(owner, workspace, profile.id)).effectiveReadiness.ready).toBe(true);
  });
});
