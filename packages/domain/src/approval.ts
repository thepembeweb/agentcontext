import type { KnowledgeScope, VersionedReference } from "./agent-composition";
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
