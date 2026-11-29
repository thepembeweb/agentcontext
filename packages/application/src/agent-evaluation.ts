import { inspectJson, type AgentDataset, type AgentDatasetInput, type AgentEvalCase, type AgentEvaluationRun,
  type AgentRunInput, type AssertionResult, type EvaluationAssertion, type EvaluationWindow, type QualityMetric, type VersionedReference } from "@agentcontext/domain";
import type { AgentEvaluationRepository, AgentJudge, AuthorisationService, AuthorisationWriteProof, Clock, IdGenerator } from "@agentcontext/ports";
import { deterministicAssertion, summariseAssertions, compareAgentRuns } from "./agent-assertions";
import { canonicalEvaluationValue, evaluationDigest, readAgentEvidence, type ProjectTask } from "./agent-evidence";
import { type ExecutionDecoder, type ExecutionService, ExecutionNotFoundError } from "./execution-service";
import { AuthorisationDeniedError } from "./authorisation";
import type { AuditService, AuditInput } from "./audit";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";

type Guard = () => boolean;
interface Dependencies {
  executions: ExecutionService; repo: AgentEvaluationRepository; judge: AgentJudge; project: ProjectTask;
  dataset: ExecutionDecoder<AgentDatasetInput>; submit: ExecutionDecoder<AgentRunInput>;
  reply: ExecutionDecoder<{ method: "scripted-judge"; simulated: true; metric: QualityMetric; rubric: VersionedReference;
    judgeVersion: string; score: number | null; reason: "scripted-score" | "missing-script" }>;
  mode: EvaluationWindow["mode"]; generation(): number; iam: AuthorisationService; current(proof: AuthorisationWriteProof): boolean;
  ids: IdGenerator; clock: Clock; audit: AuditService;
}
const hidden = () => new PlatformNotFoundError("Agent evaluation unavailable");
function disclose<T>(data: T, guards: Guard[]) {
  const current = () => guards.every(check => check());
  if (!current()) throw hidden();
  return { data, current };
}

export class AgentEvaluationService {
  constructor(private readonly d: Dependencies) {}

  async auditedReadOrWrite<T>(actor: RequestActor, ws: string, operation: () => Promise<T>) {
    try { return await operation(); }
    catch (error) {
      if (error instanceof AuthorisationDeniedError || error instanceof PlatformNotFoundError || error instanceof ExecutionNotFoundError) {
        await this.d.audit.record({ organisationId: actor.organisationId, workspaceId: /^[a-zA-Z0-9_.:-]{1,128}$/u.test(ws) ? ws : null,
          actorId: actor.principalId, requestId: actor.requestId, action: "agent-evaluation:access", resourceType: "permission",
          resourceId: null, outcome: "denied", metadata: { evaluatorVersion: 1, reasonCode: "ACCESS_DENIED" } }).catch(() => {});
      }
      throw error;
    }
  }

  private async manage(actor: RequestActor, ws: string, session: Guard) {
    const proof = await this.d.iam.requireForWrite({ ...actor, workspaceId: ws, action: "permission:manage" });
    const generation = this.d.generation();
    return () => session() && this.d.generation() === generation && this.d.current(proof);
  }

  private scoped(actor: RequestActor, ws: string) {
    return this.d.repo.datasets().filter(d => d.organisationId === actor.organisationId && d.workspaceId === ws &&
      d.generation === this.d.generation() && d.createdBy === actor.principalId);
  }

  private async references(actor: RequestActor, ws: string, cases: AgentEvalCase[], session: Guard) {
    return Promise.all(cases.map(async c => {
      const current = await this.d.executions.trajectoryDisclosure(actor, ws, c.referenceExecutionId, session);
      const record = await this.d.executions.owned(actor, ws, c.referenceExecutionId);
      if (!record.terminalOutcome) throw new PlatformInvalidInputError("Case reference requires a terminal execution");
      const protectedResult = record.status === "succeeded" ?
        await this.d.executions.resultDisclosure(actor, ws, record.id, undefined, session) : null;
      const task = protectedResult && this.d.project(protectedResult.data, record);
      if (protectedResult && !task) throw hidden();
      if (c.referenceAnswer && ![task?.answer, ...(task?.excerpts ?? [])].some(text => text?.includes(c.referenceAnswer!))) throw hidden();
      if (c.assertions.some(a => a.rule.kind === "citation" && !task?.revisions.includes(a.rule.revisionId))) throw hidden();
      return () => current() && (!protectedResult || protectedResult.current());
    }));
  }

  private auditInput(actor: RequestActor, ws: string, action: AuditInput["action"], dataset: AgentDataset,
    runId?: string, executionId?: string): AuditInput {
    return { organisationId: actor.organisationId, workspaceId: ws, actorId: actor.principalId,
      requestId: actor.requestId, action, resourceType: runId ? "evaluation-run" : "evaluation-dataset",
      resourceId: runId ?? dataset.id, outcome: "success", metadata: { datasetId: dataset.id, datasetVersion: dataset.version,
        evaluatorVersion: 1, ...(executionId && { correlationId: executionId }) } };
  }

  async save(actor: RequestActor, ws: string, input: unknown, session: Guard, previous?: { id: string; version: number }) {
    const manage = await this.manage(actor, ws, session);
    const parsed = this.d.dataset.safeParse(input);
    if (!parsed.success) throw new PlatformInvalidInputError("Invalid agent evaluation dataset");
    const prior = previous && this.scoped(actor, ws).filter(v => v.id === previous.id).at(-1);
    if (previous && !prior) throw hidden();
    if (prior && prior.version !== previous?.version) throw new PlatformConflictError("Dataset version changed");
    const guards = [manage, ...await this.references(actor, ws, [...(prior?.cases ?? []), ...parsed.data.cases], session)];
    const row: AgentDataset = { ...parsed.data, id: prior?.id ?? this.d.ids.next("agent-dataset") + "-g" + this.d.generation(), version: (prior?.version ?? 0) + 1,
      createdAt: this.d.clock.now().toISOString(), generation: this.d.generation(), createdBy: actor.principalId, organisationId: actor.organisationId, workspaceId: ws };
    const audit = this.d.audit.createEvent(this.auditInput(actor, ws, prior ? "agent-evaluation:version" : "agent-evaluation:dataset", row));
    const saved = await this.d.repo.saveDataset(row, prior?.version ?? 0, audit, disclose(row, guards).current);
    if (!saved) throw new PlatformConflictError("Dataset capacity, version or authority changed");
    return disclose(saved, guards);
  }

  async datasets(actor: RequestActor, ws: string, session: Guard, id?: string) {
    const guards = [await this.manage(actor, ws, session)], rows = this.scoped(actor, ws);
    const selected = id ? rows.filter(d => d.id === id) : [...new Map(rows.map(d => [d.id, d])).values()];
    const data = [];
    for (const d of selected) {
      try { guards.push(...await this.references(actor, ws, d.cases, session)); data.push(d); }
      catch (err) { if (!(err instanceof ExecutionNotFoundError || err instanceof PlatformNotFoundError)) throw err; }
    }
    if (id && !data.length) throw hidden();
    return disclose(data, guards);
  }

  private async score(a: EvaluationAssertion, c: AgentEvalCase, task: import("@agentcontext/domain").TaskProjection | null, current: Guard): Promise<AssertionResult> {
    if (a.rule.kind !== "quality") throw new Error("Expected a quality metric");
    const { metric, rubric } = a.rule;
    const base = { id: a.id, required: false, method: "scripted-judge" as const, simulated: true, score: null, evidence: [] };
    if (["context-recall","answer-correctness","answer-similarity"].includes(metric) && !c.referenceAnswer) {
      return { ...base, verdict: "not-evaluated", reason: "missing-reference" };
    }
    const answer = task?.answer ?? null, excerpts = task?.excerpts ?? [];
    if (["context-precision", "context-recall", "faithfulness"].includes(metric) && !excerpts.length) {
      return { ...base, verdict: "indeterminate", reason: "insufficient-evidence" };
    }
    const input = { metric, rubric, answer, reference: c.referenceAnswer, excerpts };
    if (answer === null || inspectJson(input, 8192, { content: true }) !== "allow") return { ...base, verdict: "indeterminate", reason: "insufficient-evidence" };
    if (!current()) throw hidden();
    try {
      const parsed = this.d.reply.safeParse(await this.d.judge.judge({ ...input, answer }));
      if (parsed.success && parsed.data.metric === metric && parsed.data.rubric.id === rubric.id &&
          parsed.data.rubric.version === rubric.version && parsed.data.judgeVersion === this.d.judge.version) {
        const { score, reason } = parsed.data;
        return { ...base, score, reason, verdict: score === null ? "not-evaluated" : score >= 0.8 ? "pass" : "fail" };
      }
    } catch { /* Provider exceptions never become evaluation content. */ }
    return { ...base, verdict: "indeterminate", reason: "invalid-judge" };
  }

  async submit(actor: RequestActor, ws: string, raw: unknown, session: Guard) {
    const manage = await this.manage(actor, ws, session), parsed = this.d.submit.safeParse(raw);
    if (!parsed.success) throw new PlatformInvalidInputError("Invalid agent evaluation submission");
    const { idempotencyKey, ...input } = parsed.data;
    const dataset = this.scoped(actor, ws).find(d => d.id === input.datasetId && d.version === input.datasetVersion);
    const c = dataset?.cases.find(row => row.id === input.caseId);
    if (!dataset || !c) throw hidden();
    const guards = [manage, ...await this.references(actor, ws, dataset.cases, session)];
    const scope = JSON.stringify([actor.organisationId, ws, dataset.generation, actor.principalId]);
    const existing = () => this.d.repo.submission(scope, idempotencyKey);
    const replay = (r: AgentEvaluationRun) => {
      if (r.datasetId !== dataset.id || r.datasetVersion !== dataset.version || r.caseId !== c.id ||
          r.executionId !== input.executionId) throw new PlatformConflictError("Submission key already used");
      return this.get(actor, ws, r.id, session);
    };
    const prior = existing();
    if (prior) return replay(prior);
    const anchor = await this.d.executions.owned(actor, ws, c.referenceExecutionId);
    const expected = await this.d.executions.question(actor, ws, anchor.id, session);
    const target = await this.d.executions.owned(actor, ws, input.executionId);
    const original = await this.d.executions.question(actor, ws, target.id, session);
    if (target.agentProfileId !== anchor.agentProfileId || canonicalEvaluationValue(original) !== canonicalEvaluationValue(expected)) {
      throw new PlatformInvalidInputError("Execution does not match the case input and profile");
    }
    guards.push(await this.d.executions.trajectoryDisclosure(actor, ws, target.id, session));
    const allowed = disclose(input, guards).current;
    const id = this.d.ids.next("agent-evaluation") + "-g" + this.d.generation();
    const submitted = this.auditInput(actor, ws, "agent-evaluation:submit", dataset, id, target.id);
    await this.d.audit.record(submitted);
    try {
      const { evidence, current } = await readAgentEvidence(this.d.executions, this.d.project, this.d.mode, actor, ws, target.id, session);
      guards.push(current);
      const results = [];
      for (const a of c.assertions) results.push(a.rule.kind === "quality" ?
        await this.score(a, c, evidence.task, allowed) : deterministicAssertion(a, evidence));
      const run: AgentEvaluationRun = { ...input, id, createdBy: actor.principalId, completedAt: this.d.clock.now().toISOString(),
        status: "completed", evaluatorVersion: 1, caseDigest: await evaluationDigest(c), judgeVersion: this.d.judge.version,
        window: evidence.window, results, ...summariseAssertions(c, results) };
      if (!allowed()) throw hidden();
      const saved = await this.d.repo.saveRun(run, scope, idempotencyKey,
        this.d.audit.createEvent({ ...submitted, action: "agent-evaluation:complete" }), allowed);
      if (!saved) {
        const raced = existing();
        if (raced) {
          const result = await replay(raced);
          await this.d.audit.record({ ...submitted, action: "agent-evaluation:processing", metadata: { ...submitted.metadata, reasonCode: "ALREADY_COMPLETED" } });
          return disclose(result.data, [result.current]);
        }
        throw new PlatformConflictError("Evaluation capacity or authority changed");
      }
      return disclose(saved, guards);
    } catch (error) {
      await this.d.audit.record({ ...submitted, action: "agent-evaluation:processing", resourceType: "evaluation-run", outcome: "failure" });
      throw error;
    }
  }

  async get(actor: RequestActor, ws: string, id: string, session: Guard) {
    const manage = await this.manage(actor, ws, session);
    const run = this.d.repo.runs().find(r => r.id === id && r.createdBy === actor.principalId &&
      r.window.organisationId === actor.organisationId && r.window.workspaceId === ws && r.window.generation === this.d.generation());
    const dataset = run && this.scoped(actor, ws).find(d => d.id === run.datasetId && d.version === run.datasetVersion);
    if (!run || !dataset) throw hidden();
    return disclose(run, [manage, ...await this.references(actor, ws, dataset.cases, session),
      await this.d.executions.trajectoryDisclosure(actor, ws, run.executionId, session),
      ...(run.window.status === "succeeded" ? [(await this.d.executions.resultDisclosure(actor, ws, run.executionId, undefined, session)).current] : [])]);
  }

  async history(actor: RequestActor, ws: string, session: Guard) {
    const guards = [await this.manage(actor, ws, session)], data = [];
    for (const r of this.d.repo.runs().filter(r => r.createdBy === actor.principalId && r.window.workspaceId === ws &&
      r.window.organisationId === actor.organisationId && r.window.generation === this.d.generation())) {
      try { const run = await this.get(actor, ws, r.id, session); data.push(run.data); guards.push(run.current); }
      catch (err) { if (!(err instanceof ExecutionNotFoundError || err instanceof PlatformNotFoundError)) throw err; }
    }
    return disclose(data, guards);
  }

  async compare(actor: RequestActor, ws: string, baselineId: string, candidateId: string, session: Guard) {
    const a = await this.get(actor, ws, baselineId, session), b = await this.get(actor, ws, candidateId, session);
    const comparison = disclose(compareAgentRuns(a.data, b.data), [a.current, b.current]);
    await this.d.audit.record({ organisationId: actor.organisationId, workspaceId: ws, actorId: actor.principalId,
      requestId: actor.requestId, action: "agent-evaluation:compare", resourceType: "evaluation-run", resourceId: baselineId, outcome: "success",
      metadata: { correlationId: candidateId, datasetId: a.data.datasetId, datasetVersion: a.data.datasetVersion, evaluatorVersion: 1 } });
    return disclose(comparison.data, [comparison.current]);
  }
}
