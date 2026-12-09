import { isIndependentJiraTaskCreation, isJiraCreate, jiraProjectId } from "./jira-write";
import type { AwsCapability, AwsRegion } from "./aws-connector";
import type { VersionedReference } from "./agent-composition";
import type { WorkspaceRole } from "./identity";
import type { ToolInvocationResource, ToolResourceIdentity } from "./tool-invocation";

export const toolPolicyEffects = ["allow", "approval-required", "deny"] as const;
export type ToolPolicyEffect = typeof toolPolicyEffects[number];
export const toolPolicyReasons = ["NO_MATCH", "POLICY_ALLOWED", "TOOL_POLICY_DENIED", "TOOL_APPROVAL_REQUIRED"] as const;
export const maxWorkspaceToolPolicies = 64;

export interface ToolPolicyInput {
  name: string;
  subject: { kind: "members" } | { kind: "user"; userId: string } | { kind: "role"; role: WorkspaceRole };
  tool: { kind: "family"; id: string } | ({ kind: "exact" } & VersionedReference);
  agentProfileId: string | null;
  scope: { kind: "jira-project"; connectorId: string; projectKey: string; capability: "jira:issue:create" } | { kind: "any" } | { kind: "connector"; connectorId: string } |
    { kind: "resource"; connectorId: string; resourceId: string; region: AwsRegion; capability: AwsCapability };
  approval?: { minimumRole: WorkspaceRole; lifetimeMs: number } | undefined;
  effect: ToolPolicyEffect;
  status: "active" | "disabled";
  expiresAt: string | null;
}
export interface ToolPermissionPolicy extends ToolPolicyInput {
  id: string;
  organisationId: string;
  workspaceId: string;
  revision: number;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}
export type RetiredToolPolicy = Pick<ToolPermissionPolicy, "id" | "organisationId" | "workspaceId" | "revision"> & { status: "retired" };
export interface ToolPolicyContext {
  organisationId: string;
  workspaceId: string;
  principalId: string;
  role: WorkspaceRole;
  agentProfileId: string;
  profileVersionId: string;
  graph: VersionedReference;
  generation: number;
  executionId: string;
  invocationId: string;
  attemptId: string | null;
  argumentHash: string;
  tool: VersionedReference;
  connectorId: string | null;
  capability: string | null;
  resource: ToolInvocationResource | undefined;
}
export interface ToolPolicyDecision {
  context: ToolPolicyContext;
  epoch: number;
  evaluatedAt: number;
  validUntil: number | null;
  applicable: VersionedReference[];
  governing: VersionedReference | null;
  effect: ToolPolicyEffect;
  reason: typeof toolPolicyReasons[number];
}
export function evaluateToolPolicies(context: ToolPolicyContext, policies: readonly ToolPermissionPolicy[], epoch: number, time: number,
  protectedIndependentJira = false): ToolPolicyDecision {
  const applicable: VersionedReference[] = [];
  let governing: VersionedReference | null = null;
  let effect: ToolPolicyEffect = "allow";
  let validUntil: number | null = null;
  for (const policy of policies) {
    const { subject, tool, scope } = policy;
    if (policy.organisationId !== context.organisationId || policy.workspaceId !== context.workspaceId ||
        policy.status !== "active" || (policy.agentProfileId !== null && policy.agentProfileId !== context.agentProfileId) ||
        tool.id !== context.tool.id || (tool.kind === "exact" && tool.version !== context.tool.version) ||
        (subject.kind === "role" && subject.role !== context.role) || (subject.kind === "user" && subject.userId !== context.principalId)) continue;
    if (scope.kind !== "any" && scope.connectorId !== context.connectorId) continue;
    if (scope.kind === "jira-project" && (context.capability !== scope.capability ||
        context.resource?.id !== jiraProjectId(scope.projectKey) || context.resource.region !== undefined || context.resource.members)) continue;
    if (scope.kind === "resource") {
      const matches = (row: ToolResourceIdentity) => row.id === scope.resourceId && row.region === scope.region;
      if (scope.capability !== context.capability || !context.resource ||
          !(matches(context.resource) || context.resource.members?.some(matches))) continue;
    }
    if (policy.expiresAt !== null) {
      const expiry = Date.parse(policy.expiresAt);
      if (!Number.isFinite(expiry)) throw new Error("Invalid policy expiry");
      if (time >= expiry) continue;
      validUntil = Math.min(expiry, validUntil ?? expiry);
    }
    const reference = { id: policy.id, version: policy.revision };
    applicable.push(reference);
    if (toolPolicyEffects.indexOf(policy.effect) > toolPolicyEffects.indexOf(effect) ||
        (policy.effect === effect && (!governing || policy.id < governing.id))) {
      governing = reference;
      effect = policy.effect;
    }
  }
  applicable.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (isJiraCreate(context.tool) && effect === "allow") effect = "deny";
  if (isIndependentJiraTaskCreation(context.tool)) {
    if (!protectedIndependentJira || !governing) effect = "deny";
    else if (effect === "allow") effect = "approval-required";
  }
  return { context, epoch, evaluatedAt: time, validUntil, applicable, governing, effect, reason: effect === "deny" ? "TOOL_POLICY_DENIED" :
    effect === "approval-required" ? "TOOL_APPROVAL_REQUIRED" : applicable.length ? "POLICY_ALLOWED" : "NO_MATCH" };
}
