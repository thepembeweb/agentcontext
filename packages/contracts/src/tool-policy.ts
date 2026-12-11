import { TimestampDto } from "./timestamp";
import { JiraProjectKeyDto } from "./jira-write";
import { z } from "zod";
import { WorkspaceRoles, awsReadCapabilities, toolPolicyEffects } from "@agentcontext/domain";
import { AwsResourceScopeDto } from "./aws-connector";
import { VersionedReferenceDto } from "./agent-composition";

const id = VersionedReferenceDto.shape.id;
const revision = VersionedReferenceDto.shape.version;
export const JiraPolicyScopeDto = z.object({ kind: z.literal("jira-project"), connectorId: id, projectKey: JiraProjectKeyDto, capability: z.literal("jira:issue:create") }).strict();
const policyInput = z.object({
  name: z.string().trim().min(1).max(100),
  subject: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("members") }).strict(),
    z.object({ kind: z.literal("role"), role: z.enum(WorkspaceRoles) }).strict(),
    z.object({ kind: z.literal("user"), userId: id }).strict()
  ]),
  tool: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("family"), id }).strict(),
    VersionedReferenceDto.extend({ kind: z.literal("exact") }).strict()
  ]),
  agentProfileId: id.nullable(),
  scope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("any") }).strict(),
    z.object({ kind: z.literal("connector"), connectorId: id }).strict(),
    JiraPolicyScopeDto,
    z.object({ kind: z.literal("resource"), connectorId: id, resourceId: AwsResourceScopeDto.shape.providerResourceId,
      region: AwsResourceScopeDto.shape.region, capability: z.enum(awsReadCapabilities) }).strict()
  ]),
  approval: z.object({ minimumRole: z.enum(WorkspaceRoles), lifetimeMs: z.number().int().min(1).max(3_600_000) }).strict().optional(),
  effect: z.enum(toolPolicyEffects),
  status: z.enum(["active", "disabled"]),
  expiresAt: z.string().max(32).datetime().nullable()
}).strict();
const validApproval = (policy: z.infer<typeof policyInput>) => !policy.approval || policy.effect === "approval-required";
export const ToolPolicyInputDto = policyInput.refine(validApproval, "Approval settings require an approval policy");
const policyRecord = policyInput.extend({
  id, organisationId: id, workspaceId: id, revision, createdBy: id, createdAt: TimestampDto,
  updatedBy: id, updatedAt: TimestampDto
}).strict();
export const ToolPermissionPolicyDto = policyRecord.refine(validApproval, "Invalid approval configuration");
export const ToolPolicyUpdateDto = z.object({ expectedRevision: revision, policy: ToolPolicyInputDto }).strict();
export const ToolPolicyLifecycleDto = policyRecord.pick({ id: true, revision: true, status: true, effect: true })
  .extend({ selectorsAvailable: z.boolean() }).strict();
export const ToolPolicyRetireDto = ToolPolicyUpdateDto.pick({ expectedRevision: true }).strict();
export const ToolPolicyRetirementDto = policyRecord.pick({ id: true, revision: true }).extend({ status: z.literal("retired") }).strict();
export const ToolPolicyParams = z.object({ id }).strict();
export const ToolPolicyItemParams = ToolPolicyParams.extend({ policyId: id }).strict();
