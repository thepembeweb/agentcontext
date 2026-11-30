import { z } from "zod";
import { comparisonModes, referenceOrigins, agentComparisonChanges, approvalStatuses, evaluationMeasures, evaluationObservations, evaluationReasons, evaluationVerdicts,
  inspectJson, qualityMetrics, taskOutcomes, type AgentDatasetInput, type AgentEvaluationRun } from "@agentcontext/domain";
import { CitationPointerDto } from "./knowledge-assistant";
import { AgentCompositionDto, RequestedExecutionLimitsDto, ModelConfigurationDto, VersionedReferenceDto as ref } from "./agent-composition";
import { ExecutionBudgetDto, ExecutionFailureCodeDto, ExecutionStatusDto } from "./execution";
import { TraceCursorDto, TracePageDto } from "./execution-trace";

const id = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/u);
const count = z.number().int().safe().nonnegative();
const revision = count.positive();
const score = z.number().finite().min(0).max(1);
const bounds = { min: count, max: count };
const rule = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("approved-jira-issue") }).strict(),
  z.object({ kind: z.literal("failure-code"), code: ExecutionFailureCodeDto }).strict(),
  z.object({ kind: z.literal("selected"), tool: ref }).strict(),
  z.object({ kind: z.literal("invocations"), tool: ref, unit: z.enum(["logical","admitted"]), ...bounds }).strict(),
  z.object({ kind: z.literal("ordered"), tools: z.array(ref).min(1).max(16) }).strict(),
  z.object({ kind: z.literal("denied-before-issue"), tool: ref }).strict(),
  z.object({ kind: z.literal("approval"), tool: ref, status: z.enum(approvalStatuses) }).strict(),
  z.object({ kind: z.enum(["original-effect", "late-effect"]), tool: ref, effect: z.enum(["unknown","completed","completed-failure","not-executed"]) }).strict(),
  z.object({ kind: z.literal("measure"), measure: z.enum(evaluationMeasures), ...bounds }).strict(),
  z.object({ kind: z.literal("observation"), event: z.enum(evaluationObservations) }).strict(),
  z.object({ kind: z.literal("terminal"), status: z.enum(["succeeded","failed","cancelled"]) }).strict(),
  z.object({ kind: z.literal("task"), outcome: z.enum(taskOutcomes) }).strict(),
  z.object({ kind: z.literal("citation"), revisionId: id, source: CitationPointerDto.strict().optional() }).strict(),
  z.object({ kind: z.literal("lambda-report"), resourceId: z.string().min(1).max(256), metric: z.enum(["Duration","Errors","Throttles"]) }).strict(),
  z.object({ kind: z.literal("quality"), metric: z.enum(qualityMetrics), rubric: ref }).strict()
]).refine(r => (!("min" in r) || r.min <= r.max) && (r.kind !== "citation" || !r.source || r.source.revisionId === r.revisionId));
export const AgentEvaluationRuleDto = rule;
export { evaluationMeasures, evaluationObservations, qualityMetrics, referenceOrigins, taskOutcomes };
const assertion = z.object({ id, required: z.boolean(), rule }).strict().refine(a => a.rule.kind !== "quality" || !a.required);
const unique = (values: string[]) => new Set(values).size === values.length;
const testCase = z.object({ id, name: z.string().trim().min(1).max(120), referenceExecutionId: id,
  referenceAnswer: z.string().trim().min(1).max(1200).nullable(), assertions: z.array(assertion).min(1).max(32),
  referenceOrigin: z.enum(referenceOrigins).optional(),
  expectedSources: z.array(CitationPointerDto.strict()).max(6).optional(),
  harmonicMetrics: z.array(id).max(6)
}).strict().refine(c => {
  const selected = c.assertions.filter(a => c.harmonicMetrics.includes(a.id)).map(a => a.rule);
  if (c.referenceOrigin && c.referenceAnswer === null) return false;
  if (c.referenceOrigin === "published-source" && !c.expectedSources?.length) return false;
  if (!unique((c.expectedSources ?? []).map(p => JSON.stringify(p)))) return false;
  return unique(c.assertions.map(a => a.id)) && unique(c.harmonicMetrics) && selected.length === c.harmonicMetrics.length &&
    selected.every(r => r.kind === "quality") && unique(selected.map(r => r.kind === "quality" ? r.metric : "")) &&
    new Set(selected.map(r => r.kind === "quality" && JSON.stringify([r.rubric.id, r.rubric.version]))).size <= 1;
});
const dataset = z.object({ name: z.string().trim().min(1).max(120), description: z.string().max(500),
  cases: z.array(testCase).min(1).max(16).refine(c => unique(c.map(row => row.id))) }).strict();
const guarded = (v: unknown) => inspectJson(v, 65536, { content: true }) === "allow";
export const AgentDatasetInputDto = dataset.refine(guarded) satisfies z.ZodType<AgentDatasetInput>;
export const AgentDatasetVersionInputDto = dataset.extend({ expectedVersion: revision }).refine(guarded);
export const AgentDatasetDto = dataset.extend({ id, version: revision, organisationId: id, workspaceId: id, generation: revision,
  createdBy: id, createdAt: z.string().datetime() });
export const AgentEvalSubmitDto = z.object({ datasetId: id, datasetVersion: revision, caseId: id, executionId: id, idempotencyKey: id }).strict();
export const AgentJudgeReplyDto = z.object({ method: z.literal("scripted-judge"), simulated: z.literal(true),
  metric: z.enum(qualityMetrics), rubric: ref, judgeVersion: id, score: score.nullable(),
  reason: z.enum(["scripted-score","missing-script"]) }).strict().refine(r => (r.score === null) === (r.reason === "missing-script"));
const verdict = z.enum(evaluationVerdicts);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const AgentEvalRunDto = AgentEvalSubmitDto.omit({ idempotencyKey: true }).extend({
  id, createdBy: id, completedAt: z.string().datetime(), status: z.literal("completed"), evaluatorVersion: revision,
  caseDigest: digest, judgeVersion: id, window: z.object({ snapshotId: TraceCursorDto, executionId: id, organisationId: id,
    workspaceId: id, generation: revision, profile: ref, profileVersionId: id, graph: ref, model: ModelConfigurationDto,
    skills: AgentCompositionDto.innerType().shape.skills.optional(), limits: RequestedExecutionLimitsDto.optional(), inputDigest: digest.optional(),
    configurationDigest: digest, mode: z.enum(["simulated-graph","browser-replay"]), floor: count, head: count, status: ExecutionStatusDto,
    revision, failureCode: ExecutionFailureCodeDto.nullable(), budget: ExecutionBudgetDto, observationLoss: z.boolean(), completeness: TracePageDto.shape.completeness, ledgerComplete: z.boolean(),
    available: z.boolean(), retainedCounts: TracePageDto.shape.retainedCounts, taskOutcome: z.enum(taskOutcomes).nullable(),
    measures: z.object({ tokens: count.nullable(), costUsdMicros: count.nullable(), elapsedMs: count.nullable(),
      logicalInvocations: count.nullable(), admittedAttempts: count.nullable(), jiraEntries: count.nullable(), jiraEffects: count.nullable() }).strict()
  }).strict(), results: z.array(z.object({ id, required: z.boolean(), verdict, reason: z.enum(evaluationReasons),
    method: z.enum(["deterministic","scripted-judge"]), simulated: z.boolean(), score: score.nullable(), evidence: z.array(z.string().max(640)).max(16),
    receipt: z.object({ approvalId: id, attemptId: id.nullable(), resolvedAt: z.string().datetime().nullable(), consumedAt: z.string().datetime().nullable() }).strict().optional()
  }).strict()).min(1).max(32),
  verdict, counts: z.object({ pass: count, fail: count, indeterminate: count, "not-evaluated": count }).strict(),
  quality: z.object({ measured: count, selected: count, harmonicMean: score.nullable() }).strict()
}).refine(r => r.evaluatorVersion === 1 || !!(r.window.skills && r.window.limits && r.window.inputDigest)) satisfies z.ZodType<AgentEvaluationRun>;
export const AgentComparisonQuery = z.object({ mode: z.enum(comparisonModes).optional() }).strict();
export const AgentComparisonDto = z.object({ baselineId: id, candidateId: id, compatible: z.boolean(), mode: z.enum(comparisonModes),
  incompatibility: z.enum(["definition","input","evidence-mode","configuration"]).nullable(),
  configuration: z.object({ baselineProfile: ref, candidateProfile: ref, baselineDigest: digest, candidateDigest: digest,
    graphChanged: z.boolean(), modelChanged: z.boolean(), skillsChanged: z.boolean().nullable(), limitsChanged: z.boolean().nullable() }).strict(), changes: z.array(z.object({
  id, kind: z.enum(agentComparisonChanges) }).strict()).max(110) }).strict();
