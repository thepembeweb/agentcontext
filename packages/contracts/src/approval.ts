import { TimestampDto } from "./timestamp";
import { JiraCreateInputDto, IndependentJiraTaskApprovalPreviewDto } from "./jira-write";
import { z } from "zod";
import { approvalReasons, approvalStatuses, maxWorkspaceToolPolicies, WorkspaceRoles, type ApprovalBinding, type ApprovalPreview } from "@agentcontext/domain";
import { KnowledgeScopeDto, VersionedReferenceDto } from "./agent-composition";
import { LambdaMetricsInputDto } from "./model-gateway-fixtures";
import { LambdaConfigInputDto, LambdaListInputDto, LambdaLogsInputDto, LambdaMetricsV2InputDto } from "./lambda-tools";
import { CitationPointerDto, KnowledgeSearchDto } from "./knowledge-assistant";
import { ToolInvocationIntentDto } from "./tool-invocation";

const id = VersionedReferenceDto.shape.id;
const revision = VersionedReferenceDto.shape.version;
const intent = ToolInvocationIntentDto.shape;
export const ApprovalSuspensionDto = z.object({ approvalId: id, invocationId: intent.invocationId, checkpointId: z.string().min(1).max(128) }).strict();
export const NativeApprovalInterruptDto = z.object({ id: z.string().min(1).max(128), value: ApprovalSuspensionDto }).strict();
export const ApprovalPreviewDto = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("jira-create-issue@1"), parameters: JiraCreateInputDto, issueType: z.literal("Task"), provider: z.literal("synthetic-jira") }).strict(),
  IndependentJiraTaskApprovalPreviewDto,
  z.object({ operation: z.literal("lambda-list@2"), parameters: LambdaListInputDto }).strict(),
  z.object({ operation: z.literal("lambda-config@2"), parameters: LambdaConfigInputDto }).strict(),
  z.object({ operation: z.literal("lambda-metrics@1"), parameters: LambdaMetricsInputDto }).strict(),
  z.object({ operation: z.literal("lambda-metrics@2"), parameters: LambdaMetricsV2InputDto }).strict(),
  z.object({ operation: z.literal("lambda-logs@1"), parameters: LambdaLogsInputDto }).strict(),
  z.object({ operation: z.literal("search-published@2"), queryDisclosure: z.literal("withheld") }).strict(),
  z.object({ operation: z.literal("search-published@3"), queryDisclosure: z.literal("withheld"), parameters: KnowledgeSearchDto.omit({ query: true }) }).strict(),
  z.object({ operation: z.literal("exact-citation@2"), citation: CitationPointerDto.strict() }).strict()
]) satisfies z.ZodType<ApprovalPreview>;

function matchesTool(value: { tool: { id: string; version: number }; preview: ApprovalPreview }) {
  return value.preview.operation === value.tool.id + "@" + value.tool.version;
}

export const ApprovalBindingDto = z.object({
  organisationId: id, workspaceId: id, principalId: id, executionId: id, generation: revision,
  agentProfileId: id, profileVersionId: id, graph: VersionedReferenceDto, invocationId: intent.invocationId,
  tool: intent.tool, preview: ApprovalPreviewDto, argumentHash: intent.argumentsHash, hashAlgorithm: intent.argumentHashAlgorithm,
  connectorId: intent.connectorId, capability: id.nullable(), resource: intent.resource.unwrap().nullable(),
  knowledgeScopes: z.array(KnowledgeScopeDto).max(16), citation: CitationPointerDto.strict().nullable(),
  obligations: z.array(VersionedReferenceDto).min(1).max(maxWorkspaceToolPolicies)
}).strict().refine(b => matchesTool(b) && b.obligations.every((p,i) => i === 0 || p.id > b.obligations[i-1]!.id) &&
  (b.connectorId === null ? b.resource === null && b.capability === null && b.knowledgeScopes.length > 0 :
    b.resource !== null && b.capability !== null && b.knowledgeScopes.length === 0 && b.citation === null)) satisfies z.ZodType<ApprovalBinding>;
export const ApprovalSummaryDto = z.object({ id, revision, status: z.enum(approvalStatuses),
  createdAt: TimestampDto, expiresAt: TimestampDto }).strict();
export const ApprovalDetailDto = ApprovalSummaryDto.extend({ tool: VersionedReferenceDto, executionId: id,
  preview: ApprovalPreviewDto, requestDescription: z.string().min(1).max(160),
  relationship: z.enum(["requester", "eligible-reviewer"]),
  target: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("connector"), capability: id, resource: intent.resource.unwrap() }).strict(),
    z.object({ kind: z.literal("knowledge"), workspaceCount: z.number().int().min(1).max(16), workspaces: z.array(id).min(1).max(16), citation: CitationPointerDto.strict().nullable() }).strict()
  ]), minimumRole: z.enum(WorkspaceRoles), resolution: z.object({ decision: z.enum(["approved","denied"]),
    reason: z.enum(approvalReasons), at: TimestampDto }).strict().nullable() }).strict().refine(matchesTool);
export const ResolveApprovalDto = z.object({ expectedRevision: revision, decision: z.enum(["approved","denied"]), reason: z.enum(approvalReasons) }).strict();
export const ApprovalParams = z.object({ id, approvalId: id }).strict();
