import type { VersionedReference } from "./agent-composition";
import type { ToolAttemptReceipt } from "./tool-invocation";

export const jiraCreate = {
  tool: { id: "jira-create-issue", version: 1 },
  inputSchema: { id: "schema-jira-create-issue-input", version: 1 },
  outputSchema: { id: "schema-jira-create-issue-output", version: 1 },
  adapterId: "synthetic-jira-create-issue-v1",
  provider: "jira",
  capability: "jira:issue:create",
  effect: "provider-idempotent"
} as const;

export const independentJiraTaskCreation = {
  tool: { id: jiraCreate.tool.id, version: 2 },
  inputSchema: jiraCreate.inputSchema,
  outputSchema: { id: "schema-jira-independent-task-outcome", version: 1 },
  capability: jiraCreate.capability,
  provider: jiraCreate.provider,
  effect: "non-idempotent"
} as const;

export const jiraTaskAckSchema = { id: "schema-jira-follow-up-ack", version: 1 } as const;

export function isJiraCreate(tool: VersionedReference) {
  return tool.id === jiraCreate.tool.id && tool.version === jiraCreate.tool.version;
}

export function isIndependentJiraTaskCreation(tool: VersionedReference) {
  return tool.id === independentJiraTaskCreation.tool.id && tool.version === independentJiraTaskCreation.tool.version;
}

export interface JiraIssueInput { projectKey: string; summary: string; description: string }
export const jiraProjectId = (key: string) => "project-" + key.toLowerCase();
export interface SyntheticJiraIssue {
  provider: "synthetic-jira"; projectId: string; projectKey: string; issueType: "Task";
  issueId: string; issueKey: string; createdAt: string;
}

/** The consumer receipt is evidence of the original attempt. It is never an operation key. */
export interface WriteOperationBinding {
  provider: "synthetic-jira"; organisationId: string; workspaceId: string; generation: number;
  executionId: string; connectorId: string; projectId: string; invocationId: string;
  operationKey: string; argumentHash: string; tool: VersionedReference; approvalId: string; attemptId: string;
}
export interface ConsumedWriteOperation {
  binding: WriteOperationBinding;
  receipt: ToolAttemptReceipt;
}

export function sameWriteOperation(a: WriteOperationBinding, b: WriteOperationBinding): boolean {
  return a.provider === b.provider && a.organisationId === b.organisationId && a.workspaceId === b.workspaceId &&
    a.generation === b.generation && a.executionId === b.executionId && a.connectorId === b.connectorId &&
    a.projectId === b.projectId && a.invocationId === b.invocationId && a.operationKey === b.operationKey &&
    a.argumentHash === b.argumentHash && a.tool.id === b.tool.id && a.tool.version === b.tool.version &&
    a.approvalId === b.approvalId && a.attemptId === b.attemptId;
}
export type WriteActivity = "write-entered" | "write-confirmed" | "write-reconciliation-attempted" | "write-reconciliation-confirmed" | "write-reconciliation-absent" | "write-reconciliation-unresolved";
export interface JiraEffect {
  binding: WriteOperationBinding; issue: SyntheticJiraIssue;
}
export type WriteObservation = { status: "confirmed"; effect: JiraEffect } |
{ status: "absent"; binding: WriteOperationBinding } | { status: "unknown" };
