import { z } from "zod";
import { approvalReasons, approvalStatuses, maxWorkspaceToolPolicies, WorkspaceRoles, type ApprovalBinding } from "@agentcontext/domain";
import { KnowledgeScopeDto, VersionedReferenceDto } from "./agent-composition";
import { CitationPointerDto } from "./knowledge-assistant";
import { ToolInvocationIntentDto } from "./tool-invocation";

const id = VersionedReferenceDto.shape.id;
const revision = VersionedReferenceDto.shape.version;
const intent = ToolInvocationIntentDto.shape;
export const ApprovalBindingDto = z.object({
  organisationId: id, workspaceId: id, principalId: id, executionId: id, generation: revision,
  agentProfileId: id, profileVersionId: id, graph: VersionedReferenceDto, invocationId: intent.invocationId,
  tool: intent.tool, argumentHash: intent.argumentsHash, hashAlgorithm: intent.argumentHashAlgorithm,
  connectorId: intent.connectorId, capability: id.nullable(), resource: intent.resource.unwrap().nullable(),
  knowledgeScopes: z.array(KnowledgeScopeDto).max(16), citation: CitationPointerDto.strict().nullable(),
  obligations: z.array(VersionedReferenceDto).min(1).max(maxWorkspaceToolPolicies)
}).strict().refine(b => b.obligations.every((p,i) => i === 0 || p.id > b.obligations[i-1]!.id) &&
  (b.connectorId === null ? b.resource === null && b.capability === null && b.knowledgeScopes.length > 0 :
    b.resource !== null && b.capability !== null && b.knowledgeScopes.length === 0 && b.citation === null)) satisfies z.ZodType<ApprovalBinding>;
export const ApprovalSummaryDto = z.object({ id, revision, status: z.enum(approvalStatuses),
  createdAt: z.string().datetime(), expiresAt: z.string().datetime() }).strict();
export const ApprovalDetailDto = ApprovalSummaryDto.extend({ tool: VersionedReferenceDto, executionId: id,
  relationship: z.enum(["requester", "eligible-reviewer"]),
  target: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("connector"), capability: id, resource: intent.resource.unwrap() }).strict(),
    z.object({ kind: z.literal("knowledge"), workspaceCount: z.number().int().min(1).max(16), citation: CitationPointerDto.strict().nullable() }).strict()
  ]), minimumRole: z.enum(WorkspaceRoles), resolution: z.object({ decision: z.enum(["approved","denied"]),
    reason: z.enum(approvalReasons), at: z.string().datetime() }).strict().nullable() }).strict();
export const ResolveApprovalDto = z.object({ expectedRevision: revision, decision: z.enum(["approved","denied"]), reason: z.enum(approvalReasons) }).strict();
export const ApprovalParams = z.object({ id, approvalId: id }).strict();
