import { expect, it, vi } from "vitest";
import { ScriptedAgentJudge } from "@agentcontext/adapters-mock";
import { CitationPointerDto } from "@agentcontext/contracts/knowledge-assistant";
import type { AgentDatasetInput, QualityMetric } from "@agentcontext/domain";
import { fixture, owner, workspace } from "./graph-test-fixture";
import { current, question, required, search, exact } from "./agent-evaluation-fixture";
import { knowledgeDecision } from "./scripted-knowledge";
import { proposal } from "./management-test-fixture";

it("compares immutable native profile versions against independent reviewed evidence omitted by the input anchor", async () => {
  const f = await fixture({ question, script: r => r.composition.modelConfiguration.maxOutputTokens === 500
    ? { kind: "structured", value: { action: "answer" } } : knowledgeDecision(r) });
  await f.process();
  const healthy = await f.inspect(), state = f.state, engine = state.agentEvaluation;
  const profileId = f.record.agentProfileId, repo = state.compositionRepository;
  const prior = (await repo.findProfileVersion(profileId, f.record.compositionSnapshot.agentProfileVersionId))!;
  const version = { ...prior, id: profileId + "-reviewed-v3", version: prior.version + 1,
    modelConfiguration: { ...prior.modelConfiguration, maxOutputTokens: 500 },
    executionLimits: { ...prior.executionLimits, maxToolInvocations: 3 } };
  expect(await repo.appendVersion(version, prior.id)).toBe("updated");
  const candidate = await state.executionService.create(owner, workspace, { agentProfileId: profileId, knowledgeQuestion: { question } });
  await f.process();
  const early = await state.executionRepository.findById(candidate.id);
  expect(early?.status).toBe("succeeded");
  expect(f.requests.filter(r => r.executionId === f.record.id)).toHaveLength(3);
  expect(f.requests.filter(r => r.executionId === candidate.id)).toHaveLength(1);
  // Reviewer obtains the exact historical source through authorised publication retrieval, independently of either answer.
  const sourceWorkspace = "workspace-checkout";
  const hits = await state.retrieval.search(owner, sourceWorkspace, { query: "checkout order processing", strategy: "lexical", topK: 5 });
  const source = CitationPointerDto.strip().parse(hits.find(h => h.title === "Checkout order flow" || h.citation.excerpt.includes("Order Worker handles checkout order processing."))!.citation);
  const reviewed = "The Order Worker is responsible for processing checkout orders.";
  const metrics: QualityMetric[] = ["context-precision", "context-recall", "answer-relevancy", "answer-correctness", "answer-similarity", "faithfulness"];
  const input: AgentDatasetInput = { name: "Reviewed checkout", description: "", cases: [{ id: "checkout", name: "Order ownership",
    referenceExecutionId: candidate.id, referenceOrigin: "reviewer-authored", referenceAnswer: reviewed, expectedSources: [source],
    assertions: [required("cited", { kind: "citation", revisionId: source.revisionId, source }), required("tools", { kind: "ordered", tools: [search, exact] }),
      ...metrics.map(metric => ({ id: metric, required: false, rule: { kind: "quality" as const, metric, rubric: { id:"reviewed-demo", version:1 } } }))],
    harmonicMetrics: ["faithfulness","answer-correctness"] }] };
  const saved = (await engine.save(owner, workspace, input, current)).data;
  const submit = (executionId: string, key: string, datasetVersion = 1) => engine.submit(owner, workspace,
    { datasetId: saved.id, datasetVersion, caseId: "checkout", executionId, idempotencyKey: key }, current);
  const spy = vi.spyOn(ScriptedAgentJudge.prototype, "judge");
  try {
    const baseline = (await submit(f.record.id, "healthy")).data;
    expect(baseline.verdict).toBe("pass");
    const args = spy.mock.calls.map(([arg]) => arg);
    expect(args.find(a => a.metric === "answer-relevancy")).toMatchObject({ question, answer: expect.stringContaining("Order Worker") });
    expect(args.find(a => a.metric === "answer-correctness")).toMatchObject({ reference: reviewed });
    for (const metric of ["context-precision","context-recall"]) expect(args.find(a => a.metric === metric)).toMatchObject({
      question, expectedExcerpts: [expect.stringContaining("Order Worker")], excerpts: expect.any(Array)
    });
    const failed = (await submit(candidate.id, "early")).data;
    expect(failed.window).toMatchObject({ taskOutcome: "insufficient", measures: { logicalInvocations: 0 } });
    expect(failed.quality.harmonicMean).toBeNull();
    expect(failed.results.find(r => r.id === "cited")?.verdict).toBe("fail");
    const compare = (a: string, b: string, mode: "repeatability" | "candidate") => engine.compare(owner, workspace, a, b, current, mode);
    expect((await compare(baseline.id, failed.id, "repeatability")).data).toMatchObject({ compatible:false, incompatibility:"configuration" });
    const report = await compare(baseline.id, failed.id, "candidate");
    expect(report.data).toMatchObject({ compatible:true, changes: expect.arrayContaining([{id:"cited",kind:"pass-to-fail"},{id:"faithfulness",kind:"pass-to-unresolved"}]),
      configuration: { baselineProfile: {version: prior.version}, candidateProfile:{version: version.version}, modelChanged:true, limitsChanged:true, graphChanged:false } });
    expect(report.data.configuration.baselineDigest).not.toBe(report.data.configuration.candidateDigest);
    expect((await compare(failed.id, baseline.id, "candidate")).data.compatible).toBe(true);
    const repairedVersion = { ...prior, id: profileId + "-reviewed-v4", version: version.version + 1 };
    expect(await repo.appendVersion(repairedVersion, version.id)).toBe("updated");
    const repaired = await state.executionService.create(owner, workspace, { agentProfileId:profileId, knowledgeQuestion:{question} });
    await f.process();
    const improved = (await submit(repaired.id, "repaired")).data;
    expect(improved.results.find(r => r.id === "cited")?.verdict).toBe("pass");
    expect(improved.window).toMatchObject({ profile:{version:4}, taskOutcome:"answered" });
    expect((await compare(failed.id, improved.id, "candidate")).data.compatible).toBe(true);
    const c = input.cases[0]!;
    const legacyCase = { ...c, referenceExecutionId:f.record.id, expectedSources:[], referenceAnswer:"Order Worker handles checkout order processing." };
    delete legacyCase.referenceOrigin;
    const legacy = await engine.save(owner, workspace, { ...input, cases:[legacyCase] }, current);
    expect(legacy.data.cases[0]?.referenceOrigin).toBe("execution-excerpt");
    const revised = { ...input, cases: [{ ...c, referenceOrigin: "published-source" as const, referenceAnswer: "Order Worker handles checkout order processing." }] };
    const v2 = (await engine.save(owner, workspace, revised, current, {id:saved.id,version:1})).data;
    expect(v2.version).toBe(2);
    const measured = (await submit(f.record.id,"v2",2)).data;
    expect((await compare(baseline.id, measured.id, "candidate")).data.incompatibility).toBe("definition");
    expect((await engine.datasets(owner, workspace, current, saved.id)).data[0]?.cases).toEqual(saved.cases);
    expect(await repo.findProfileVersion(profileId, prior.id)).toEqual(prior);
    expect(await f.inspect()).toEqual(healthy);
    expect(await state.executionRepository.findById(candidate.id)).toEqual(early);
    expect((await engine.get(owner, workspace, baseline.id, current)).data).toEqual(baseline);
    expect((await engine.get(owner, workspace, failed.id, current)).data).toEqual(failed);
    for (const [actor, ws] of [[{ ...owner, organisationId:"other" }, workspace], [owner, sourceWorkspace]] as const) {
      await expect(engine.compare(actor, ws, baseline.id, failed.id, current, "candidate")).rejects.toThrow();
    }
    const other = await state.management.publish(owner, workspace, await proposal(f, "knowledge"));
    const wrong = await state.executionService.create(owner, workspace, { agentProfileId:other.id, knowledgeQuestion:{question} });
    await expect(submit(wrong.id, "wrong-profile")).rejects.toThrow(/match/);
    const inaccessible = { ...c, expectedSources: [{ ...source, chunkId: "missing" }] };
    await expect(engine.save(owner, workspace, { ...input, cases:[inaccessible] }, current)).rejects.toThrow();
    await expect(engine.save(owner, workspace, { ...input, cases:[{ ...c, expectedSources:[] }] }, current)).rejects.toThrow();
    await expect(engine.save(owner, workspace, { ...input, cases:[{ ...c, referenceAnswer:"AC_CANARY_AUTHORED" }] }, current)).rejects.toThrow();
    await expect(engine.save(owner, workspace, { ...input, cases:[{ ...c, referenceOrigin:"published-source", referenceAnswer:reviewed }] }, current)).rejects.toThrow();
    const withdraw = () => state.resourceGrants.add({ ...owner, principalId:"user-maya" }, sourceWorkspace, { resourceId:source.documentId,
      resourceType:"knowledge-document", subjectType:"user", subjectId:owner.principalId, effect:"deny", actions:["knowledge:read"], expiresAt:null });
    spy.mockImplementationOnce(async () => { await withdraw(); return {}; });
    await expect(submit(candidate.id, "during-judge")).rejects.toThrow();
    expect(report.current()).toBe(false);
    await expect(engine.get(owner, workspace, failed.id, current)).rejects.toThrow();
    await expect(engine.compare(owner, workspace, failed.id, baseline.id, current, "candidate")).rejects.toThrow();
    expect((await engine.datasets(owner, workspace, current)).data.some(d => d.id === saved.id)).toBe(false);
    await expect(engine.save(owner, workspace, input, current)).rejects.toThrow();
  } finally { spy.mockRestore(); }
});
