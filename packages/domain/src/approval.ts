import type { KnowledgeScope, VersionedReference } from "./agent-composition";
import type { LambdaEventKind, LambdaMetric, LambdaResource, LambdaStatistic, LambdaWindowInput, lambdaPeriods } from "./lambda-tools";
import type { RetrievalStrategies } from "./knowledge-resources";
import type { WorkspaceRole } from "./identity";
import type { ToolAttemptReceipt, ToolInvocationResource, toolArgumentsHashAlgorithm } from "./tool-invocation";
import type { KnowledgeCitation } from "./knowledge-resources";

export const approvalStatuses = ["pending", "approved", "denied", "expired", "invalidated", "consumed"] as const;
export type ApprovalStatus = typeof approvalStatuses[number];
export const approvalReasons = ["reviewed", "insufficient-evidence", "outside-purpose"] as const;
export type ApprovalReason = typeof approvalReasons[number];
export const maxWorkspaceApprovals = 256;
export const defaultApprovalRule = { minimumRole: "owner", lifetimeMs: 300_000 } as const;
export type ApprovalCitation = Pick<KnowledgeCitation, "workspaceId" | "collectionId" | "documentId" | "revisionId" | "chunkId">;
type LambdaTarget = Pick<LambdaResource, "resourceId" | "region">;
export type ApprovalPreview =
  | { operation: "jira-create-issue@1"; parameters: import("./jira-write").JiraIssueInput; issueType: "Task"; provider: "synthetic-jira" }
  | { operation: "jira-create-issue@2"; parameters: import("./jira-write").JiraIssueInput; issueType: "Task";
      provider: "atlassian-jira"; cloudId: string; projectId: string; authorityHash: string;
      creation?: { issueTypeId: string; fieldsHash: string } | undefined }
  | { operation: "lambda-list@2"; parameters: { region?: LambdaResource["region"] | undefined } }
  | { operation: "lambda-config@2"; parameters: LambdaTarget }
  | { operation: "lambda-metrics@1"; parameters: { functionName: string; minutes: number } }
  | { operation: "lambda-metrics@2"; parameters: LambdaTarget & { window: LambdaWindowInput; periodSeconds: typeof lambdaPeriods[number]; metric: LambdaMetric; statistic: LambdaStatistic } }
  | { operation: "lambda-logs@1"; parameters: LambdaTarget & { window: LambdaWindowInput; limit: number; category?: LambdaEventKind | undefined } }
  | { operation: "search-published@2"; queryDisclosure: "withheld" }
  | { operation: "search-published@3"; queryDisclosure: "withheld"; parameters: { strategy: typeof RetrievalStrategies[number]; topK: number; rerank: boolean } }
  | { operation: "exact-citation@2"; citation: ApprovalCitation };

export const approvalDescriptions = {
  "jira-create-issue@1": "Create one Task in the displayed synthetic Jira project.",
  "jira-create-issue@2": "Create one Task in the displayed Jira Cloud site and project.",
  "lambda-list@2": "List eligible Lambda functions in the requested inventory scope.",
  "lambda-config@2": "Inspect configuration metadata for the selected Lambda function.",
  "lambda-metrics@1": "Read the selected function’s synthetic p95 latency for the requested minutes.",
  "lambda-metrics@2": "Read the selected Lambda metric and statistic over the requested window.",
  "lambda-logs@1": "Read a bounded selection of redacted Lambda log events.",
  "search-published@2": "Search eligible published knowledge using lexical retrieval. Search terms are withheld.",
  "search-published@3": "Search eligible published knowledge with the displayed retrieval settings. Search terms are withheld.",
  "exact-citation@2": "Retrieve the specified revision and chunk of a previously discovered citation."
} as const satisfies Record<ApprovalPreview["operation"], string>;

/** Protected correlation written as the native interrupt value on the proposal checkpoint. */
export interface ApprovalSuspension {
  approvalId: string;
  invocationId: string;
  checkpointId: string;
}

export interface ApprovalBinding {
  organisationId: string;
  workspaceId: string;
  generation: number;
  principalId: string;
  executionId: string;
  agentProfileId: string;
  profileVersionId: string;
  graph: VersionedReference;
  invocationId: string;
  tool: VersionedReference;
  argumentHash: string;
  hashAlgorithm: typeof toolArgumentsHashAlgorithm;
  preview: ApprovalPreview;
  connectorId: string | null;
  capability: string | null;
  resource: ToolInvocationResource | null;
  knowledgeScopes: readonly KnowledgeScope[];
  citation: ApprovalCitation | null;
  obligations: readonly VersionedReference[];
}
export interface HumanApproval {
  id: string;
  binding: ApprovalBinding;
  epoch: number;
  minimumRole: WorkspaceRole;
  createdAt: string;
  expiresAt: string;
  revision: number;
  status: ApprovalStatus;
  resolution: { actorId: string; at: string; reason: ApprovalReason; decision: "approved" | "denied"; expectedRevision: number } | null;
  consumption: { receipt: ToolAttemptReceipt; at: string } | null;
}
export type ApprovalConsumption = NonNullable<HumanApproval["consumption"]>;
export type ApprovalWitnessState = "not-requested" | "not-entered" | "entered" | "completed";

/** The consumption and its success audit were committed before the acknowledgement failed. */
export class ApprovalConsumptionCommittedError extends Error {
  readonly kind = "consumption-committed";
  constructor(readonly approvalId: string, readonly revision: number, readonly consumption: ApprovalConsumption,
    readonly witness: ApprovalWitnessState, cause: unknown) {
    super("Approval consumption committed before acknowledgement failed", { cause });
  }
}
export function canTransitionApproval(from: ApprovalStatus, to: ApprovalStatus) {
  if (from === "pending") return ["approved", "denied", "invalidated", "expired"].includes(to);
  return from === "approved" && ["consumed", "invalidated", "expired"].includes(to);
}
/** Validate the shape of committed history independently of the caller's proposed transition. */
export function validApprovalRecord(row: HumanApproval) {
  const b = row.binding, r = row.resolution, use = row.consumption;
  const start = Date.parse(row.createdAt), end = Date.parse(row.expiresAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || !Number.isSafeInteger(row.epoch) || row.epoch < 0 ||
      !Number.isSafeInteger(row.revision) || row.revision < 1 || !b.obligations.length) return false;
  if (r) {
    const resolved = Date.parse(r.at);
    if (!Number.isFinite(resolved) || resolved < start || resolved >= end || r.actorId === b.principalId ||
        !approvalReasons.includes(r.reason) || r.expectedRevision !== 1) return false;
  }
  if ((row.status === "pending" && r !== null) || (row.status === "approved" && r?.decision !== "approved") ||
      (row.status === "denied" && r?.decision !== "denied")) return false;
  if (row.status !== "consumed") return use === null;
  if (!use || r?.decision !== "approved") return false;
  const { receipt } = use, time = Date.parse(use.at);
  return time >= Date.parse(r.at) && time < end && receipt.invocationId === b.invocationId &&
    receipt.attemptId === b.invocationId + ":a" + receipt.ordinal &&
    receipt.fence.executionId === b.executionId && receipt.fence.simulationGeneration === b.generation;
}

export function effectiveApprovalStatus(row: HumanApproval, now: number, epoch: number): ApprovalStatus {
  if (row.status !== "pending" && row.status !== "approved") return row.status;
  if (now >= Date.parse(row.expiresAt)) return "expired";
  return row.epoch === epoch ? row.status : "invalidated";
}
