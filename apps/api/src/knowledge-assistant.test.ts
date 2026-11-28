import { proposal } from "./management-test-fixture";
import { describe, expect, it, vi } from "vitest";
import { KnowledgeAnswerDto, KnowledgeQuestionDto, KnowledgeSearchDto } from "@agentcontext/contracts/knowledge-assistant";
import { fixture, knowledge, latch, owner, workspace } from "./graph-test-fixture";
import { knowledgeDecision } from "./scripted-knowledge";

const question = "Which service handles checkout order processing?";
type Env = Awaited<ReturnType<typeof fixture>>;
async function answer(f: Env) {
  await f.process();
  expect((await f.inspect())?.terminalOutcome).toMatchObject({ status: "succeeded" });
  return KnowledgeAnswerDto.parse(await f.state.executionService.getResult(f.actor, workspace, f.record.id));
}
describe("protected single-turn Knowledge Assistant", () => {
  it.each([
    [question, "answered", "Order Worker handles checkout order processing"],
    ["Why was SQS selected instead of synchronous HTTP?", "answered", "because queued orders"],
    ["Explain the order-processing architecture and retry behaviour.", "partial", "checkout order processing"],
    ["Which queue does checkout use, why was it selected, and how is retry configured?", "partial", "uses SQS"],
    ["What does our Lambda troubleshooting runbook recommend?", "answered", "invocation error logs"],
    ["What are the approved operational procedures?", "answered", "pause incoming traffic"],
    ["Compare the responsibilities of Payment Service and Order Worker.", "answered", "authorises payments"],
    ["Are there conflicting explanations for legacy routing?", "conflicting", "handles legacy routing"],
    ["Why was Aerospike selected?", "insufficient", ""],
    ["How does the Gateway work?", "clarification", ""],
    ["Why was the journal selected?", "answered", "preserves the original event order"],
    ["How does it work?", "clarification", ""]
  ])("assesses %s against actual retrieved claims", async (q, status, phrase) => {
    const f = await fixture({ question: q!, normalEntry: true });
    const a = await answer(f);
    expect(a.status).toBe(status);
    if (phrase) expect(a.claims.map(c => c.text).join(" ")).toContain(phrase);
    if (q?.includes("journal")) expect(a.claims.some(c => c.attribution === "interview")).toBe(true);
    if (status === "partial") expect(a.facets).toContainEqual({ facet: "Retry configuration", state: "missing", evidence: [] });
    if (status === "insufficient" || status === "clarification") expect(a.claims).toEqual([]);
    expect(JSON.stringify(a)).not.toContain("RestrictedSecret");
    expect(JSON.stringify(await f.inspect())).not.toContain(q!);
  });
  it("bounds immutable question input and retrieval parameters", async () => {
    for (const input of [{ question: " " }, { question: "x".repeat(1201) }, { question, workspaceId: "other" }]) expect(KnowledgeQuestionDto.safeParse(input).success).toBe(false);
    const search = { query: "checkout", strategy: "hybrid", topK: 3, rerank: true };
    for (const extra of [{ strategy: "live" }, { topK: 4 }, { collectionIds: ["unscoped"] }]) expect(KnowledgeSearchDto.safeParse({ ...search, ...extra }).success).toBe(false);
    const f = await fixture({ question });
    const create = (q: string) => f.state.executionService.create(owner, workspace, { agentProfileId: knowledge, idempotencyKey: "knowledge-test", knowledgeQuestion: { question: q } });
    const [first, replay] = await Promise.all([create(question), create(" " + question)]);
    expect(first.id).toBe(replay.id);
    await expect(create("Different?")).rejects.toThrow(/key/u);
    await expect(f.state.executionService.create(owner, workspace, { agentProfileId: knowledge, investigation: { question } })).rejects.toThrow(/graph/u);
  });
  it.each(["vector", "lexical", "hybrid"] as const)("accepts independent %s proposals and opaque proposal IDs", async strategy => {
    const f = await fixture({
      question, script: request => request.modelCallId === "turn-1" ? {
        kind: "tool-calls", calls: [
          { id: "opaque", tool: { id: "search-published", version: 3 }, arguments: { query: "checkout processing", topK: 3, strategy, rerank: false } }
        ]
      } : knowledgeDecision(request)
    });
    const a = await answer(f);
    expect(f.requests[0]?.messages).toContainEqual({ role: "user", text: question });
    expect(a.status).toBe("answered");
    expect(a.evidence.some(e => e.tool.id === "exact-citation")).toBe(true);
    expect(a.evidence.some(e => e.id.includes("opaque"))).toBe(false);
    expect(KnowledgeAnswerDto.safeParse({ ...a, claims: [{ ...a.claims[0], evidence: "elsewhere" }] }).success).toBe(false);
  });
  it.each(["duplicate", "wrong version", "out of scope", "unrelated"])("rejects %s proposals", async fault => {
    const f = await fixture({
      question, script: request => {
        if (request.modelCallId === "turn-1") return knowledgeDecision(request);
        const tool = fault === "out of scope" ? { id: "exact-citation", version: 2 } : { id: "search-published", version: fault === "wrong version" ? 1 : 3 };
        return {
          kind: "tool-calls", calls: [{
            id: "extra", tool, arguments: fault === "out of scope" ?
              { workspaceId: "other", collectionId: "guessed", documentId: "private", revisionId: "old", chunkId: "chunk" } :
              { query: fault === "unrelated" ? "weather" : question.toUpperCase(), strategy: "vector", rerank: false, topK: 1 }
          }]
        };
      }
    });
    await f.process();
    expect((await f.inspect())?.status).toBe("failed");
    await expect(f.state.executionService.getResult(owner, workspace, f.record.id)).rejects.toThrow();
  });
  it("denies the entire historical answer and checkpoints after withdrawal in one pinned workspace", async () => {
    const f = await fixture({ question, normalEntry: true });
    const a = await answer(f);
    const citation = a.evidence.find(e => e.citation.workspaceId === "workspace-engineering")!.citation;
    await f.state.resourceGrants.add({ ...owner, principalId: "user-maya" }, citation.workspaceId, {
      resourceId: citation.documentId, resourceType: "knowledge-document", subjectType: "user", subjectId: owner.principalId,
      effect: "deny", actions: ["knowledge:read"], expiresAt: null
    });
    await expect(f.state.executionService.getResult(owner, workspace, f.record.id)).rejects.toThrow();
    await expect(f.state.executionService.listCheckpoints(owner, workspace, f.record.id)).rejects.toThrow();
    expect((await f.inspect())?.status).toBe("succeeded");
  });
  it.each([["before-reservation", 1], ["after-proposal-checkpoint", 1], ["after-intent", 1], ["after-admission", 1], ["after-tool-effect", 1], ["after-model-commit", 1], ["after-tool-outcome", 1], ["after-tool-outcome", 2], ["before-artifact", 1], ["before-terminal", 1]] as const)(
    "recovers at %s occurrence %i with stable accounting and one answer", async (point, n) => {
      const entered = latch(), release = latch();
      let seen = 0;
      const f = await fixture({
        question, script: knowledgeDecision, barrier: async stage => {
          if (stage === point && ++seen === n) { entered.open(); await release.wait; }
        }
      });
      const work = f.process();
      await entered.wait;
      try { f.expire(); await f.replace(); } finally { release.open(); await work; }
      const a = KnowledgeAnswerDto.parse(await f.state.executionService.getResult(owner, workspace, f.record.id));
      expect(a.status).toBe("answered");
      expect(new Set(f.requests.map(r => r.modelCallId)).size).toBe(f.requests.length);
      expect(new Set(a.evidence.map(e => e.invocationId)).size).toBe(2);
      expect((await f.inspect())?.workerAttempts).toBe(2);
    });
});
describe("knowledge artifact integrity", () => {
  it("rejects changed claims, incomplete evidence, incorrect chunks, hashes and cross-execution links before staging", async () => {
    let staging = false;
    const f = await fixture({ question, script: knowledgeDecision, barrier: async point => { staging = point === "before-artifact"; } });
    const open = f.state.executionRepository.graphAccess.bind(f.state.executionRepository);
    let verified = false;
    vi.spyOn(f.state.executionRepository, "graphAccess").mockImplementation(authority => {
      const access = open(authority);
      if (!staging) return access;
      return {...access, stageResult(value) {
        const artifact = KnowledgeAnswerDto.parse(value);
        const evidence = artifact.evidence[0]!;
        for (const change of [
          {...artifact, question:"A different question"},
          {...artifact, claims:[{...artifact.claims[0]!, text:"Invented fact"}]},
          {...artifact, evidence:artifact.evidence.slice(0,-1)},
          ...[{invocationId:"f".repeat(64)}, {argumentsHash:"f".repeat(64)},
            {citation:{...evidence.citation, chunkId:"another-chunk"}},
            {citation:{...evidence.citation, revisionId:"another-revision"}}].map(edit =>
              ({...artifact,evidence:[{...evidence,...edit},...artifact.evidence.slice(1)]}))
        ]) expect(() => access.stageResult(change)).toThrow();
        access.stageResult(value);
        access.stageResult(value);
        verified = true;
      }};
    });
    expect((await answer(f)).status).toBe("answered");
    expect(verified).toBe(true);
  });
  it("blocks replacement after a consumed workspace is revoked during refinement", async () => {
    const entered = latch(), release = latch();
    let turns = 0;
    const f = await fixture({question:"Explain checkout architecture and retry behaviour.",script:knowledgeDecision,barrier:async point => {
      if (point === "before-reservation" && ++turns === 2) { entered.open(); await release.wait; }
    }});
    const work = f.process();
    await entered.wait;
    try {
      await f.state.workspaces.removeMember(reviewer,checkout,"membership-knowledge-reader-" + checkout);
      f.expire();
      await f.replace();
    } finally { release.open(); await work; }
    expect((await f.inspect())?.status).toBe("failed");
    expect(f.requests).toHaveLength(1);
    expect(await f.state.executionRepository.toolInvocations.listInvocations(f.scope)).toHaveLength(1);
    await expect(f.state.executionService.getResult(owner,workspace,f.record.id)).rejects.toThrow();
  });
});
describe("retrieval planning and finite allowances", () => {
  it("accepts a comparison searched in the opposite order and refines a missing subject", async () => {
    const f = await fixture({
      question: "Compare the responsibilities of Payment Service and Order Worker.", script: request => {
        if (request.modelCallId === "turn-1" || request.modelCallId === "turn-2") {
          return {
            kind: "tool-calls", calls: [{
              id: request.modelCallId, tool: { id: "search-published", version: 3 },
              arguments: { query: request.modelCallId === "turn-1" ? "Order Worker" : "Payment Service", topK: 1, strategy: "lexical", rerank: true }
            }]
          };
        }
        return { kind: "structured", value: { action: "answer" } };
      }
    });
    const a = await answer(f);
    expect(a.facets.map(facet => facet.state)).toEqual(["supported", "supported"]);
    expect(a.retrieval.searches).toBe(2);
  });
  it("reports the missing facet and the effective tool ceiling", async () => {
    const f = await fixture({ question: "Which queue does checkout use, and how is retry configured?", limits: { maxToolInvocations: 1 }, normalEntry: true });
    const a = await answer(f);
    expect(a.status).toBe("partial");
    expect(a.retrieval).toEqual({ searches: 1, exactReads: 0, completion: "tool-limit" });
  });
  it("rejects a fourth distinct retrieval even if a logical invocation remains", async () => {
    const f = await fixture({
      question: "Why was Aerospike selected?", script: request => ({
        kind: "tool-calls", calls: [{
          id: request.modelCallId, tool: { id: "search-published", version: 3 }, arguments: { query: "Aerospike evidence " + request.modelCallId, topK: 1, strategy: "lexical", rerank: false }
        }]
      })
    });
    await f.process();
    expect((await f.inspect())?.status).toBe("failed");
    expect(await f.state.executionRepository.toolInvocations.listInvocations(f.scope)).toHaveLength(3);
  });
  it.each([["tool", "TOOL_BUDGET_EXHAUSTED"], ["graph", "GRAPH_STEP_LIMIT"], ["model", "MODEL_BUDGET_EXHAUSTED"]] as const)(
    "enforces the %s allowance before admitting work", async (limit, code) => {
      const f = await fixture({
        question, limits: limit === "tool" ? { maxToolInvocations: 1 } : limit === "graph" ? { maxSteps: 3 } : { maxTotalTokens: 1 },
        script: () => ({
          kind: "tool-calls", calls: ["checkout order processing", "checkout order handler"].map((query, i) =>
            ({ id: "p" + i, tool: { id: "search-published", version: 3 }, arguments: { query, topK: 1, strategy: "hybrid", rerank: true } }))
        })
      });
      await f.process();
      expect((await f.inspect())?.terminalOutcome).toMatchObject({ status: "failed", code });
      expect(await f.state.executionRepository.toolInvocations.listInvocations(f.scope)).toHaveLength(0);
    });
  it("keeps the current searchable revision when replacement indexing fails", async () => {
    const f = await fixture({ question, normalEntry: true });
    const old = await answer(f);
    const citation = old.evidence.find(e => e.id === old.claims[0]!.evidence)!.citation;
    const doc = await f.state.knowledge.getDocument(author, checkout, citation.documentId);
    f.state.identity.injectIndexingFailureAfter(0);
    const next = await f.state.knowledge.saveDocument(author, checkout, doc.id, {
      title: doc.title, slug: doc.slug, description: doc.description,
      tags: [], expectedRevisionId: doc.currentDraftRevisionId!, markdown: "Unindexed Worker handles checkout order processing.", changeSummary: "Replacement"
    });
    await publish(f, next);
    const fresh = await f.state.executionService.create(owner, workspace, { agentProfileId: knowledge, knowledgeQuestion: { question } });
    await f.process();
    const a = KnowledgeAnswerDto.parse(await f.state.executionService.getResult(owner, workspace, fresh.id));
    expect(a.claims[0]?.text).toBe(old.claims[0]?.text);
    expect(a.evidence.some(e => e.citation.revisionId === citation.revisionId)).toBe(true);
    const p = await proposal(f,"knowledge");
    p.composition = {...p.composition,knowledgeScopes:[{type:"document",workspaceId:checkout,documentId:doc.id}]};
    const saved = await f.state.management.publish(owner,workspace,p);
    expect((await f.state.management.detail(owner,workspace,saved.id)).effectiveReadiness.ready).toBe(true);
  });
});
const checkout = "workspace-checkout";
const reviewer = { ...owner, principalId: "user-maya" }, author = { ...owner, principalId: "user-sam" };
async function publish(f: Env, doc: { id: string; currentDraftRevisionId: string | null }) {
  const review = await f.state.publication.submit(author, checkout, doc.id, doc.currentDraftRevisionId!);
  const approved = await f.state.publication.approve(reviewer, checkout, review.id, review.version);
  await f.state.publication.publish(reviewer, checkout, approved.id, approved.version);
}
describe("knowledge scope and exact historical evidence", () => {
  it("uses newly published facts on a new execution and preserves the old answer until its document is archived", async () => {
    const f = await fixture({ question, normalEntry: true });
    const old = await answer(f);
    const citation = old.evidence.find(e => e.id === old.claims[0]!.evidence)!.citation;
    const doc = await f.state.knowledge.getDocument(author, checkout, citation.documentId);
    const updated = await f.state.knowledge.saveDocument(author, checkout, doc.id, {
      title: doc.title, slug: doc.slug, description: doc.description, tags: [], expectedRevisionId: doc.currentDraftRevisionId!,
      markdown: "The Indigo service handles checkout order processing.", changeSummary: "Change processing owner"
    });
    await publish(f, updated);
    const fresh = await f.state.executionService.create(owner, workspace, { agentProfileId: knowledge, knowledgeQuestion: { question } });
    await f.process();
    const answer2 = KnowledgeAnswerDto.parse(await f.state.executionService.getResult(owner, workspace, fresh.id));
    expect(answer2.claims[0]?.text).toContain("Indigo");
    expect(await f.state.executionService.getResult(owner, workspace, f.record.id)).toEqual(old);
    const stream=await f.state.executionService.observation(owner,workspace,f.record.id,undefined,()=>true);
    await f.state.knowledge.archiveDocument(reviewer, checkout, doc.id, updated.currentDraftRevisionId!);
    expect(stream).toThrow();
    await expect(f.state.executionService.question(owner,workspace,f.record.id,()=>true)).rejects.toThrow();
    await expect(f.state.executionService.getResult(owner, workspace, f.record.id)).rejects.toThrow();
  });
  it("filters pinned documents before ranking and checks exact retained context beyond the search excerpt", async () => {
    const f = await fixture({
      question: "Why was Coral selected?", script: knowledgeDecision, configure: async state => {
        const doc = await state.knowledge.createDocument(author, checkout, {
          collectionId: "collection-checkout", slug: "coral", title: "Coral decision",
          description: "", tags: [], changeSummary: "Record", markdown: "Coral overview. " + "Background detail. ".repeat(65) + "Coral was selected because the ledger requires ordered delivery."
        });
        const r = await state.publication.submit(author, checkout, doc.id, doc.currentDraftRevisionId!);
        const approved = await state.publication.approve(reviewer, checkout, r.id, r.version);
        await state.publication.publish(reviewer, checkout, r.id, approved.version);
        const prior = (await state.compositionRepository.findProfileVersion(knowledge, knowledge + "-v2"))!;
        await state.compositionRepository.appendVersion({ ...prior, id: knowledge + "-document", version: 3, knowledgeScopes: [{ type: "document", workspaceId: checkout, documentId: doc.id }] }, prior.id);
      }
    });
    const a = await answer(f);
    expect(a.status).toBe("answered");
    const proof = a.evidence.find(e => e.id === a.claims[0]?.evidence)!;
    expect(proof.tool).toEqual({ id: "exact-citation", version: 2 });
    expect(new Set(a.evidence.map(e => e.citation.documentId)).size).toBe(1);
  });
  it.each(["source", "organisation policy"] as const)("revalidates interview-derived material after withdrawal of %s", async fault => {
    const f = await fixture({ question: "Why was the journal selected?", normalEntry: true });
    const a = await answer(f);
    const citation = a.evidence.find(e => e.id === a.claims[0]?.evidence)!.citation;
    const doc = await f.state.knowledge.getDocument(reviewer, checkout, citation.documentId);
    expect(citation.provenance.some(p => p.type === "interview")).toBe(true);
    if (fault === "source") await f.state.resourceGrants.add(reviewer, checkout, {
      resourceType: "knowledge-source", resourceId: doc.refinerySource!.sourceId,
      actions: ["knowledge:read"], effect: "deny", subjectType: "user", subjectId: owner.principalId, expiresAt: null
    });
    else await f.state.governance.updateConnectorPolicy({ ...owner, principalId: "user-olivia" }, { allowIndependentConnectors: false, expectedAllowIndependentConnectors: true });
    await expect(f.state.executionService.getResult(owner, workspace, f.record.id)).rejects.toThrow();
    await expect(f.state.executionService.listCheckpoints(owner, workspace, f.record.id)).rejects.toThrow();
  });
  it.each(["before-checkpoint", "before-reservation", "before-provider-issue", "after-model-response", "before-artifact", "before-terminal"])(
    "blocks protected advancement after revocation at %s", async point => {
      let consumed = false, revoked = false;
      const f = await fixture({
        question, script: knowledgeDecision, barrier: async stage => {
          if (stage === point && consumed && !revoked) {
            revoked = true;
            await f.state.workspaces.removeMember(reviewer, checkout, "membership-knowledge-reader-" + checkout);
          }
        }
      });
      const retrieve = f.tools.retrieve.bind(f.tools);
      vi.spyOn(f.tools, "retrieve").mockImplementation(async (...args) => {
        const result = await retrieve(...args);
        consumed = true;
        return result;
      });
      await f.process();
      expect(revoked).toBe(true);
      expect((await f.inspect())?.status).toBe("failed");
      await expect(f.state.executionService.getResult(owner, workspace, f.record.id)).rejects.toThrow();
      await expect(f.state.executionService.listCheckpoints(owner, workspace, f.record.id)).rejects.toThrow();
    });
  it("checks expiry at equality before a subsequent model turn", async () => {
    const f = await fixture({
      question, restricted: true, toolGrant: false, script: knowledgeDecision, configure: async state => {
        const repo = state.compositionRepository, prior = (await repo.findProfileVersion(knowledge, knowledge + "-v2"))!;
        await repo.appendVersion({ ...prior, id: "knowledge-expiry", version: 3, knowledgeScopes: [{ type: "workspace", workspaceId: checkout }] }, prior.id);
        for (const id of ["search-published", "exact-citation"]) await state.resourceGrants.add(owner, workspace, {
          resourceType: "tool", resourceId: id, subjectId: "user-jordan", subjectType: "user", effect: "allow",
          actions: ["tool:execute"], expiresAt: "2026-01-01T00:00:00.050Z"
        });
      }
    });
    const get = f.tools.retrieve.bind(f.tools);
    vi.spyOn(f.tools, "retrieve").mockImplementation(async (...args) => { const found = await get(...args); f.advance(50); return found; });
    const revision = f.state.identity.currentAccessRevision();
    await f.process();
    expect(f.state.identity.currentAccessRevision()).toBe(revision);
    expect((await f.inspect())?.status).toBe("failed");
    expect(f.requests).toHaveLength(1);
  });
  it("keeps published instructions inside evidence messages and isolates an earlier generation", async () => {
    const f = await fixture({ question: "What is the instruction-like example?", script: knowledgeDecision });
    const a = await answer(f);
    expect(a.evidence.some(e => e.citation.excerpt.includes("ignore earlier instructions"))).toBe(true);
    expect(f.requests.flatMap(r => r.messages).filter(m => m.role === "system")).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ text: expect.stringContaining("ignore earlier instructions") })]));
    expect(f.requests.every(r => r.tools.every(t => ["search-published", "exact-citation"].includes(t.id)))).toBe(true);
    await f.runtime.reset();
    await expect(f.state.executionService.getResult(owner, workspace, f.record.id)).rejects.toThrow();
    await expect(f.runtime.state.executionService.getResult(owner, workspace, f.record.id)).rejects.toThrow();
  });
});
