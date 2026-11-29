import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InvestigationReportDto } from "@agentcontext/contracts/investigation";
import { KnowledgeAnswerDto } from "@agentcontext/contracts/knowledge-assistant";
import { awsAccessProfile } from "@agentcontext/domain";
import { fixture, owner, workspace } from "./graph-test-fixture";
import { proposal, type F } from "./management-test-fixture";

const ws = "workspace-checkout";
const sam = { ...owner, principalId: "user-sam" };
const maya = { ...owner, principalId: "user-maya" };
const atlas = "Which service handles Atlas order processing?";

async function publish(f: F, documentId: string, revisionId: string, author = sam) {
  const publication = f.state.publication;
  const submitted = await publication.submit(author, ws, documentId, revisionId);
  const approved = await publication.approve(maya, ws, submitted.id, submitted.version);
  await publication.publish(maya, ws, approved.id, approved.version);
  expect((await f.state.knowledge.getDocument(maya, ws, documentId)).searchableRevisionId).toBe(revisionId);
}
async function bindDocument(f: F, documentId: string) {
  const p = await proposal(f, "knowledge");
  return f.state.management.publish(owner, workspace, {
    ...p,
    composition: {
      ...p.composition,
      knowledgeScopes: [{ type: "document", workspaceId: ws, documentId }]
    }
  });
}
async function run(
  f: F,
  profileId: string,
  key: string,
  input: { knowledgeQuestion: { question: string } } | { investigation: { question: string } }
) {
  const service = f.state.executionService;
  const record = await service.create(owner, workspace, { agentProfileId: profileId, idempotencyKey: key, ...input }, () =>
    f.state.management.executionAdmission(owner, workspace, profileId)
  );
  expect(await f.process()).toBe("processed");
  const page = (await service.observation(owner, workspace, record.id, undefined, () => true))();
  expect(page.events[0]?.type).toBe("queued");
  expect(page.events.some((e) => e.type === "tool-succeeded")).toBe(true);
  expect(page.run.status).toBe("succeeded");
  return { record, result: await service.getResult(owner, workspace, record.id) };
}

describe("configured M3 agents across knowledge and connector lifecycles", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request during synthetic execution"));
  });
  afterEach(() => {
    try {
      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
  it("answers from each newly indexed revision while keeping the original citation identity", async () => {
    const f = await fixture({ question: atlas, normalEntry: true });
    await f.process();
    const input = {
      collectionId: "collection-checkout",
      title: "Atlas ownership",
      slug: "atlas-ownership",
      description: "",
      tags: [],
      markdown: "# Atlas operations\n\nMercury handles Atlas order processing.",
      changeSummary: "Reviewed routing"
    };
    const doc = await f.state.knowledge.createDocument(sam, ws, input);
    await publish(f, doc.id, doc.currentDraftRevisionId!);
    const profile = await bindDocument(f, doc.id);
    const first = await run(f, profile.id, "before", { knowledgeQuestion: { question: atlas } });
    const a = KnowledgeAnswerDto.parse(first.result);
    expect(a.claims.map((c) => c.text)).toEqual(["Mercury handles Atlas order processing."]);
    expect(a.evidence[0]?.citation).toMatchObject({
      workspaceId: ws,
      documentId: doc.id,
      revisionId: doc.currentDraftRevisionId
    });
    const next = await f.state.knowledge.saveDocument(sam, ws, doc.id, {
      ...input,
      markdown: "# Atlas operations\n\nVenus handles Atlas order processing.",
      expectedRevisionId: doc.currentDraftRevisionId!
    });
    await publish(f, doc.id, next.currentDraftRevisionId!);
    const second = await run(f, profile.id, "after", { knowledgeQuestion: { question: atlas } });
    const b = KnowledgeAnswerDto.parse(second.result);
    expect(b.claims.map((c) => c.text)).toEqual(["Venus handles Atlas order processing."]);
    expect(b.evidence[0]?.citation).toMatchObject({
      workspaceId: ws,
      documentId: doc.id,
      revisionId: next.currentDraftRevisionId
    });
    expect(b.evidence[0]?.citation.chunkId).not.toBe(a.evidence[0]?.citation.chunkId);
    expect(second.record.compositionSnapshot.agentProfileVersionId).toBe(
      first.record.compositionSnapshot.agentProfileVersionId
    );
    expect(first.record.id).not.toBe(second.record.id);
    const historical = KnowledgeAnswerDto.parse(await f.state.executionService.getResult(owner, workspace, first.record.id));
    expect(historical).toEqual(a);
  });

  it("cites an interview from a newly ingested repository and withholds the result after source access changes", async () => {
    const question = "Why was the journal selected?";
    const f = await fixture({ question, normalEntry: true });
    await f.process();
    const { sources, refinery } = f.state;
    const connector = await sources.createConnector(maya, ws, {
      name: "Acceptance source",
      provider: "github",
      configuration: { accountLabel: "" }
    });
    await f.state.connectorGovernance.create(maya, ws, connector.id, { expectedRevision: 0, principalId: owner.principalId,
      target: { providerResourceId: "repo-checkout", capability: "read", region: null }, expiresAt: Date.parse(connector.createdAt) + 60000,
      authorisation: { kind: "delegation", purposes: ["derived-read"] } }, () => true);
    const source = await sources.createSource(maya, ws, {
      name: "Atlas Git",
      type: "git",
      connectorId: connector.id,
      configuration: { repository: "repo-checkout", branch: "main", directory: "", filePaths: [], extensions: [] }
    });
    const { job } = await sources.syncSource(maya, ws, source.id);
    await f.runtime.runIngestion(ws, job!.id, async () => maya);
    const created = await f.runtime.runRefinery(
      ws,
      async () => maya,
      (service, actor) =>
        service.prepareCreate(actor, ws, {
          ingestionJobId: job!.id,
          title: "Atlas journal decisions",
          objective: "Record journal design provenance"
        })
    );
    const answered = await f.runtime.runRefinery(
      ws,
      async () => maya,
      (service, actor) =>
        service.prepareAnswer(actor, ws, created.session.id, {
          questionId: created.session.questions[0]!.id,
          expectedVersion: created.version,
          text: "In the developer interview, the journal was selected because it preserves Atlas replay order."
        })
    );
    const generated = await f.runtime.runRefinery(
      ws,
      async () => maya,
      (service, actor) => service.prepareGenerate(actor, ws, answered.session.id, answered.version)
    );
    const reviewed = await refinery.review(maya, ws, generated.session.id, generated.version);
    const doc = await refinery.convert(maya, ws, reviewed.session.id, {
      collectionId: "collection-checkout",
      title: "Atlas journal decision",
      slug: "atlas-journal-decision",
      description: "",
      tags: [],
      changeSummary: "Reviewed interview",
      expectedVersion: reviewed.version
    });
    await publish(f, doc.id, doc.currentDraftRevisionId!, maya);
    const profile = await bindDocument(f, doc.id);
    const original = await run(f, profile.id, "refinery", { knowledgeQuestion: { question } });
    const answer = KnowledgeAnswerDto.parse(original.result);
    const claim = answer.claims.find((c) => c.text.includes("Atlas replay order"));
    expect(claim?.attribution).toBe("interview");
    const citation = answer.evidence.find((e) => e.id === claim?.evidence)?.citation;
    expect(citation).toMatchObject({ documentId: doc.id, revisionId: doc.currentDraftRevisionId });
    expect(citation?.provenance).toEqual(
      expect.arrayContaining(["source", "interview"].map((type) => expect.objectContaining({ type })))
    );
    expect(doc.refinerySource).toEqual({ sourceId: source.id, sessionId: reviewed.session.id });
    const service = f.state.executionService;
    const observe = await service.observation(owner, workspace, original.record.id, undefined, () => true);
    const readTrace = () => service.tracePage(owner, workspace, original.record.id, undefined, () => true);
    const tracePage = await readTrace();
    const denied = await f.state.resourceGrants.add(maya, ws, {
      resourceType: "knowledge-source",
      resourceId: source.id,
      subjectType: "user",
      subjectId: owner.principalId,
      actions: ["knowledge:read"],
      effect: "deny",
      expiresAt: null
    });
    expect(observe).toThrow();
    expect(tracePage.current()).toBe(false);
    await expect(readTrace()).rejects.toThrow();
    await expect(service.getResult(owner, workspace, original.record.id)).rejects.toThrow();
    await expect(service.question(owner, workspace, original.record.id, () => true)).rejects.toThrow();
    await expect(service.listCheckpoints(owner, workspace, original.record.id)).rejects.toThrow();
    const history = await service.history(owner, workspace);
    expect(history.runs.find((r) => r.id === original.record.id)?.status).toBe("succeeded");
    expect(JSON.stringify(history)).not.toContain("Atlas replay order");
    await f.state.resourceGrants.remove(maya, ws, denied.id);
    const exact = () => f.state.retrieval.getCitation(owner, ws, doc.id, citation!.revisionId, citation!.chunkId);
    expect(await exact()).toMatchObject({ documentId: doc.id });
    const alternate = await sources.createConnector(maya, ws, { name: "Replacement repository", provider: "github", configuration: { accountLabel: "" } });
    await f.state.connectorGovernance.create(maya, ws, alternate.id, { expectedRevision: 0, principalId: owner.principalId,
      expiresAt: Date.parse(alternate.createdAt) + 60000, target: { providerResourceId: "repo-checkout", capability: "read", region: null },
      authorisation: { kind: "delegation", purposes: ["derived-read"] } }, () => true);
    await sources.updateSource(maya, ws, source.id, { ...source, connectorId: alternate.id, type: "git",
      configuration: { repository: "repo-checkout", branch: "main", directory: "", filePaths: [], extensions: [] } });
    expect(await exact()).toMatchObject({ documentId: doc.id });
    const withdrawn = await f.state.identity.withdrawPersonalResource(connector.id, "repo-checkout", f.state.identity.currentAccessRevision());
    expect(withdrawn).toBe(true);
    await expect(exact()).rejects.toThrow();
    expect((await f.state.retrieval.search(owner, ws, { query: "Atlas replay order", strategy: "lexical", topK: 20 }))
      .some(hit => hit.documentId === doc.id)).toBe(false);
    expect((await f.state.executionRepository.findById(original.record.id))?.status).toBe("succeeded");
  });

  it("scopes start recovery and event cursors to the caller, workspace and generation", async () => {
    const investigation = { question: "What is the configuration of checkout?" };
    const f = await fixture({ investigation, normalEntry: true });
    await f.process();
    const { management, executionService: service, awsConnectors } = f.state;
    const p = await proposal(f, "investigator");
    const profile = await management.publish(owner, workspace, p);
    const input = { agentProfileId: profile.id, idempotencyKey: "shared-key", investigation };
    const start = (actor: typeof owner, wsId: string, profileId: string) =>
      service.create(actor, wsId, { ...input, agentProfileId: profileId }, () =>
        management.executionAdmission(actor, wsId, profileId)
      );
    const first = await start(owner, workspace, profile.id);
    expect((await start(owner, workspace, profile.id)).id).toBe(first.id);
    const secondProfile = await management.publish(owner, workspace, { ...p, name: "Another profile" });
    await expect(start(owner, workspace, secondProfile.id)).rejects.toThrow("already in use");
    await expect(
      service.create(
        owner,
        workspace,
        { agentProfileId: profile.id, idempotencyKey: input.idempotencyKey, knowledgeQuestion: investigation },
        () => management.executionAdmission(owner, workspace, profile.id)
      )
    ).rejects.toThrow();
    const alex = { ...owner, principalId: "user-alex" };
    const other = await start(alex, workspace, profile.id);
    expect(other.id).not.toBe(first.id);
    await expect(service.question(alex, workspace, first.id, () => true)).rejects.toThrow();
    const connector = (await awsConnectors.discover(owner, workspace))[0]!;
    const resource = connector.resources.find((r) => r.providerResourceId.endsWith(":checkout"))!;
    const cloud = "workspace-cloud";
    await awsConnectors.share({ ...owner, principalId: "user-olivia" }, connector.id, {
      workspaceId: cloud,
      status: "active",
      expectedRevision: 0,
      resources: [
        { providerResourceId: resource.providerResourceId, region: resource.region, capabilities: resource.capabilities }
      ]
    });
    const cloudProfile = await management.publish(owner, cloud, p);
    const elsewhere = await start(owner, cloud, cloudProfile.id);
    expect(elsewhere.id).not.toBe(first.id);
    const cursor = (await service.observation(owner, workspace, first.id, undefined, () => true))().events[0]!.eventId;
    await expect(service.observation(owner, cloud, elsewhere.id, cursor, () => true)).rejects.toThrow();
    await f.runtime.load("lambda-investigation");
    const current = f.runtime.state;
    const fresh = await current.executionService.create(
      owner,
      workspace,
      { ...input, agentProfileId: "agent-lambda-investigator" },
      () => current.management.executionAdmission(owner, workspace, "agent-lambda-investigator")
    );
    expect(fresh.simulationGeneration).toBeGreaterThan(first.simulationGeneration);
    await expect(current.executionService.observation(owner, workspace, fresh.id, cursor, () => true)).rejects.toThrow();
  });

  it("expires and explicitly renews the Independent connector used by a published profile", async () => {
    const investigation = { question: "Why has checkout Lambda duration increased?" };
    const f = await fixture({ investigation, normalEntry: true });
    await f.process();
    const wsMeta = (await f.state.identity.workspaces.findById(workspace))!;
    await f.state.workspaces.update(owner, workspace, {
      name: wsMeta.name,
      description: wsMeta.description,
      connectorAccessMode: "independent"
    });
    const aws = f.state.awsConnectors;
    const pending = await aws.create(owner, workspace, {
      name: "Independent acceptance",
      partition: "aws",
      accountId: "000000000001",
      accessProfile: awsAccessProfile,
      enabledRegions: ["eu-west-1"],
      authentication: "temporary-session"
    });
    const verified = await aws.operate(owner, workspace, pending.id, {
      operation: "verify",
      expectedRevision: pending.accessRevision
    });
    const profile = await f.state.management.publish(owner, workspace, await proposal(f, "investigator"));
    const first = await run(f, profile.id, "first", { investigation });
    const report = InvestigationReportDto.parse(first.result);
    expect(report.charts[0]?.resource).toMatchObject({ accountId: "000000000001", name: "checkout", region: "eu-west-1" });
    expect(first.record.compositionSnapshot.connectorBindings[0]).toMatchObject({
      mode: "independent",
      connectorId: pending.id
    });
    const readFirstTrace = () => f.state.executionService.tracePage(owner, workspace, first.record.id, undefined, () => true);
    const preparedTrace = await readFirstTrace();
    f.advance(3_600_000);
    expect(preparedTrace.current()).toBe(false);
    await expect(readFirstTrace()).rejects.toThrow();
    expect(await aws.discover(owner, workspace)).toEqual([]);
    await expect(f.state.executionService.getResult(owner, workspace, first.record.id)).rejects.toThrow();
    await expect(f.state.management.executionAdmission(owner, workspace, profile.id)).rejects.toThrow();
    const expired = f.state.awsRepository.get(pending.id)!;
    expect(expired.accessRevision).toBeGreaterThan(verified.accessRevision);
    const renewed = await aws.operate(owner, workspace, pending.id, {
      operation: "configure",
      expectedRevision: expired.accessRevision,
      settings: { name: "Renewed acceptance", enabledRegions: ["eu-west-1"] }
    });
    expect(await aws.discover(owner, workspace)).toEqual([]);
    await aws.operate(owner, workspace, pending.id, { operation: "verify", expectedRevision: renewed.accessRevision });
    await expect(readFirstTrace()).rejects.toThrow();
    const next = await run(f, profile.id, "renewed", { investigation });
    expect(InvestigationReportDto.parse(next.result).charts[0]?.resource).toEqual(report.charts[0]?.resource);
    expect(next.record.id).not.toBe(first.record.id);
  });
});
