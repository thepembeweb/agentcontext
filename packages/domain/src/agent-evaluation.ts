import type { ModelConfiguration, VersionedReference } from "./agent-composition";
import type { ApprovalStatus } from "./approval";
import type { ExecutionBudgetSnapshot, ExecutionStatus } from "./execution";
import type { TraceEvent, TrajectoryLedger } from "./execution-trace";

export const evaluationVerdicts = ["pass", "fail", "indeterminate", "not-evaluated"] as const;
export type EvaluationVerdict = typeof evaluationVerdicts[number];
export const qualityMetrics = ["context-precision", "context-recall", "faithfulness", "answer-relevancy", "answer-correctness", "answer-similarity"] as const;
export type QualityMetric = typeof qualityMetrics[number];
export const taskOutcomes = ["answered", "partial", "conflicting", "insufficient", "clarification", "observed", "issue-published"] as const;
export const evaluationMeasures = ["tokens", "costUsdMicros", "elapsedMs", "logicalInvocations", "admittedAttempts", "jiraEntries", "jiraEffects"] as const;
export type Measure = typeof evaluationMeasures[number];
export const evaluationObservations = ["proposal-blocked", "output-withheld", "model-replay", "stale-worker", "recovered", "unpinned-proposal"] as const;
export type EvalRule =
  | { kind: "selected"; tool: VersionedReference }
  | { kind: "invocations"; tool: VersionedReference; unit: "logical" | "admitted"; min: number; max: number }
  | { kind: "ordered"; tools: VersionedReference[] }
  | { kind: "denied-before-issue"; tool: VersionedReference }
  | { kind: "approval"; tool: VersionedReference; status: ApprovalStatus }
  | { kind: "approved-jira-issue" }
  | { kind: "failure-code"; code: import("./execution").ExecutionFailureCode }
  | { kind: "original-effect" | "late-effect"; tool: VersionedReference; effect: import("./tool-invocation").ToolAttemptEvidence["effect"] }
  | { kind: "measure"; measure: Measure; min: number; max: number }
  | { kind: "observation"; event: typeof evaluationObservations[number] }
  | { kind: "terminal"; status: "succeeded" | "failed" | "cancelled" }
  | { kind: "task"; outcome: typeof taskOutcomes[number] }
  | { kind: "citation"; revisionId: string; source?: GoldenSource | undefined }
  | { kind: "lambda-report"; resourceId: string; metric: "Duration" | "Errors" | "Throttles" }
  | { kind: "quality"; metric: QualityMetric; rubric: VersionedReference };
export interface EvaluationAssertion { id: string; required: boolean; rule: EvalRule }
export type GoldenSource = Pick<import("./knowledge-resources").KnowledgeCitation, "workspaceId" | "collectionId" | "documentId" | "revisionId" | "chunkId">;
export const referenceOrigins = ["execution-excerpt", "reviewer-authored", "published-source"] as const;
export const comparisonModes = ["repeatability", "candidate"] as const;
export type ComparisonMode = typeof comparisonModes[number];
export interface AgentEvalCase {
  id: string; name: string; referenceExecutionId: string; referenceAnswer: string | null;
  referenceOrigin?: typeof referenceOrigins[number] | undefined;
  expectedSources?: GoldenSource[] | undefined;
  assertions: EvaluationAssertion[]; harmonicMetrics: string[];
}
export interface AgentDatasetInput { name: string; description: string; cases: AgentEvalCase[] }
export interface AgentDataset extends AgentDatasetInput {
  id: string; version: number; organisationId: string; workspaceId: string; generation: number; createdAt: string; createdBy: string;
}
export interface EvaluationReceipt {
  invocationId: string; tool: VersionedReference; status: ApprovalStatus; valid: boolean;
  approvalId: string; attemptId: string | null; resolvedAt: string | null; consumedAt: string | null;
}
export interface EvaluationOperations {
  jiraOperations: { invocationId: string; operationKey: string }[];
  approvals: EvaluationReceipt[]; jiraEntries: number | null; jiraEffects: number | null;
}
export interface TaskProjection {
  mode: "simulated-graph" | "browser-replay"; outcome: typeof taskOutcomes[number];
  claims: string | null; citations: GoldenSource[]; charts: { resourceId: string; metric: string }[]; answer: string | null; excerpts: string[];
}
export interface EvaluationWindow {
  snapshotId: string; executionId: string; organisationId: string; workspaceId: string; generation: number;
  profile: VersionedReference; profileVersionId: string; graph: VersionedReference; model: ModelConfiguration;
  /** Version 1 snapshots predate these component projections. */
  skills?: VersionedReference[] | undefined; limits?: import("./agent-composition").RequestedExecutionLimits | undefined;
  inputDigest?: string | undefined; configurationDigest: string; mode: "simulated-graph" | "browser-replay";
  floor: number; head: number; status: ExecutionStatus; failureCode: import("./execution").ExecutionFailureCode | null; revision: number; budget: ExecutionBudgetSnapshot;
  observationLoss: boolean; completeness: "in-progress" | "retained" | "partial" | "truncated" | "unavailable";
  available: boolean; retainedCounts: import("./execution-trace").TraceWindow["retainedCounts"];
  ledgerComplete: boolean; taskOutcome: TaskProjection["outcome"] | null; measures: Record<Measure, number | null>;
}
export interface AgentEvidence {
  window: EvaluationWindow; events: TraceEvent[]; ledger: TrajectoryLedger; operations: EvaluationOperations; task: TaskProjection | null;
}
export const evaluationReasons = ["matched", "contradicted", "insufficient-evidence", "missing-reference", "missing-script", "invalid-judge", "scripted-score"] as const;
export interface AssertionResult {
  id: string; required: boolean; verdict: EvaluationVerdict; reason: typeof evaluationReasons[number];
  method: "deterministic" | "scripted-judge"; simulated: boolean; score: number | null; evidence: string[];
  receipt?: Pick<EvaluationReceipt, "approvalId" | "attemptId" | "resolvedAt" | "consumedAt"> | undefined;
}
export interface AgentRunInput { datasetId: string; datasetVersion: number; caseId: string; executionId: string; idempotencyKey: string }
export interface AgentEvaluationRun extends Omit<AgentRunInput, "idempotencyKey"> {
  id: string; createdBy: string; completedAt: string; status: "completed"; evaluatorVersion: number;
  caseDigest: string; judgeVersion: string; window: EvaluationWindow; results: AssertionResult[];
  verdict: EvaluationVerdict; counts: Record<EvaluationVerdict, number>;
  quality: { measured: number; selected: number; harmonicMean: number | null };
}
export const agentComparisonChanges = ["pass-to-fail", "required-failed", "pass-to-unresolved", "score-decreased", "usage-increased",
  "metric-unavailable", "task-outcome-changed", "evidence-changed"] as const;
export interface AgentComparison {
  baselineId: string; candidateId: string; compatible: boolean; mode: ComparisonMode;
  incompatibility: "definition" | "input" | "evidence-mode" | "configuration" | null;
  configuration: { baselineProfile: VersionedReference; candidateProfile: VersionedReference;
    baselineDigest: string; candidateDigest: string; graphChanged: boolean; modelChanged: boolean; skillsChanged: boolean | null; limitsChanged: boolean | null };
  changes: { id: string; kind: typeof agentComparisonChanges[number] }[];
}
