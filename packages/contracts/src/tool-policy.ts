import { z } from "zod";
import { WorkspaceRoles, awsReadCapabilities, toolPolicyEffects } from "@agentcontext/domain";
import { AwsResourceScopeDto } from "./aws-connector";
import { VersionedReferenceDto } from "./agent-composition";

const id = VersionedReferenceDto.shape.id;
const revision = VersionedReferenceDto.shape.version;
export const ToolPolicyInputDto = z.object({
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
    z.object({ kind: z.literal("resource"), connectorId: id, resourceId: AwsResourceScopeDto.shape.providerResourceId,
      region: AwsResourceScopeDto.shape.region, capability: z.enum(awsReadCapabilities) }).strict()
  ]),
  effect: z.enum(toolPolicyEffects),
  status: z.enum(["active", "disabled"]),
  expiresAt: z.string().max(32).datetime().nullable()
}).strict();
export const ToolPermissionPolicyDto = ToolPolicyInputDto.extend({
  id, organisationId: id, workspaceId: id, revision, createdBy: id, createdAt: z.string().datetime(),
  updatedBy: id, updatedAt: z.string().datetime()
}).strict();
export const ToolPolicyUpdateDto = z.object({ expectedRevision: revision, policy: ToolPolicyInputDto }).strict();
export const ToolPolicyLifecycleDto = ToolPermissionPolicyDto.pick({ id: true, revision: true, status: true, effect: true })
  .extend({ selectorsAvailable: z.boolean() }).strict();
export const ToolPolicyRetireDto = ToolPolicyUpdateDto.pick({ expectedRevision: true }).strict();
export const ToolPolicyRetirementDto = ToolPermissionPolicyDto.pick({ id: true, revision: true }).extend({ status: z.literal("retired") }).strict();
export const ToolPolicyParams = z.object({ id }).strict();
export const ToolPolicyItemParams = ToolPolicyParams.extend({ policyId: id }).strict();
