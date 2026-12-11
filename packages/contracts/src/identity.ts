import { z } from "zod";
import { ExecutionStatuses, traceStages } from "@agentcontext/domain/execution";
import { ToolInvocationIdDto, ToolAttemptIdDto } from "./execution-recovery";
import { ConnectorRestrictionsDto } from "./connector-governance";
import {
  safeContent, reportFormats, taskConditionTransitions, taskStatuses, taskVerdicts, toolPolicyReasons, toolPolicyEffects, ConnectorAccessModes, GrantEffects, GrantSubjects, GrantablePermissions, MembershipStatuses, OrganisationRoles, OrganisationStatuses,
  Permissions, PublicationPolicies, type ResourceGrant, ResourcePermissionMap, ResourceTypes, UserStatuses, WorkspaceRoles, WorkspaceStatuses, WorkspaceTypes
} from "@agentcontext/domain";

const id = z.string().min(1).max(128);
const timestamp = z.string().datetime();
const name = z.string().trim().min(1).max(100);

export const OrganisationConnectorPolicyDto = z.object({
  allowIndependentConnectors: z.boolean(), allowIndependentJiraTaskCreation: z.boolean().optional(), restrictions: ConnectorRestrictionsDto.optional(), revision: z.number().int().positive().safe().optional()
}).strict();
export const OrganisationConnectorPolicyResponse = z.object({ data: OrganisationConnectorPolicyDto }).strict();
export const UpdateOrganisationConnectorPolicyInput = OrganisationConnectorPolicyDto.omit({ revision: true }).extend({
  expectedRevision: z.number().int().nonnegative().safe().optional(), expectedAllowIndependentConnectors: z.boolean()
}).strict();
export const OrganisationPublicationPolicyDto = z.object({ requireIndependentReview: z.boolean() }).strict();
export const OrganisationPublicationPolicyResponse = z.object({ data: OrganisationPublicationPolicyDto }).strict();
export const UpdateOrganisationPublicationPolicyInput = OrganisationPublicationPolicyDto.extend({
  expectedRequireIndependentReview: z.boolean()
}).strict();
export const PublicationPolicyDto = z.enum(PublicationPolicies);
export const UpdateWorkspacePublicationPolicyInput = z.object({
  policy: PublicationPolicyDto, expectedPolicy: PublicationPolicyDto
}).strict();
export const WorkspacePublicationPolicyResponse = z.object({ data: z.object({
  configured: PublicationPolicyDto, effective: PublicationPolicyDto
}).strict() }).strict();
export const OrganisationDto = z.object({
  id,
  name,
  slug: z.string().min(1).max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  status: z.enum(OrganisationStatuses),
  connectorPolicy: OrganisationConnectorPolicyDto,
  publicationPolicy: OrganisationPublicationPolicyDto,
  createdAt: timestamp,
  updatedAt: timestamp
}).strict();

export const UserDto = z.object({
  id,
  organisationId: id,
  organisationRole: z.enum(OrganisationRoles),
  email: z.string().email().max(254),
  displayName: name,
  status: z.enum(UserStatuses),
  mustChangePassword: z.boolean(),
  createdAt: timestamp,
  updatedAt: timestamp,
  lastLoginAt: timestamp.nullable()
}).strict();

export const SessionDto = z.object({
  id,
  userId: id,
  createdAt: timestamp,
  expiresAt: timestamp,
  lastActivityAt: timestamp,
  revokedAt: timestamp.nullable()
}).strict();

export const WorkspaceDto = z.object({
  id,
  organisationId: id,
  name,
  description: z.string().max(1000),
  type: z.enum(WorkspaceTypes),
  connectorAccessMode: z.enum(ConnectorAccessModes),
  publicationPolicy: PublicationPolicyDto,
  status: z.enum(WorkspaceStatuses),
  createdBy: id,
  createdAt: timestamp,
  updatedAt: timestamp
}).strict();

export const WorkspaceMembershipDto = z.object({
  id,
  workspaceId: id,
  userId: id,
  role: z.enum(WorkspaceRoles),
  status: z.enum(MembershipStatuses),
  createdBy: id,
  createdAt: timestamp,
  updatedAt: timestamp
}).strict();

export const GrantActionDto = z.enum(GrantablePermissions);
export const GrantSubjectDto = z.enum(GrantSubjects);
export const GrantEffectDto = z.enum(GrantEffects);

const maxGrantActions = Math.max(...Object.values(ResourcePermissionMap).map(actions => actions.length));
const boundedGrantActions = z.array(GrantActionDto).min(1).max(maxGrantActions);
// Zod 3 still walks oversized arrays after reporting a max violation. Abort before parsing elements.
const grantActions = z.preprocess((value, ctx) => {
  if (Array.isArray(value) && value.length > maxGrantActions) {
    ctx.addIssue({ code: z.ZodIssueCode.too_big, type: "array", maximum: maxGrantActions, inclusive: true, fatal: true });
    return z.NEVER;
  }
  return value;
}, boundedGrantActions) as z.ZodEffects<typeof boundedGrantActions, z.output<typeof boundedGrantActions>, z.input<typeof boundedGrantActions>>;

const grantFields = {
  resourceType: z.enum(ResourceTypes), resourceId: id, subjectType: GrantSubjectDto, subjectId: id,
  actions: grantActions, effect: GrantEffectDto
};
type GrantInput = Omit<ResourceGrant, "id" | "workspaceId" | "createdBy" | "createdAt">;

function checkGrant(grant: GrantInput, ctx: z.RefinementCtx) {
  if (grant.actions.some(action => !ResourcePermissionMap[grant.resourceType].includes(action)) ||
      new Set(grant.actions).size !== grant.actions.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["actions"], message: "Invalid actions for resource type" });
  }
  if (grant.subjectType === "workspace-role" && !WorkspaceRoles.some(role => role === grant.subjectId)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["subjectId"], message: "Invalid workspace role" });
  }
}

export const ResourceGrantDto: z.ZodType<ResourceGrant> = z.object({
  id, workspaceId: id, ...grantFields, createdBy: id, createdAt: timestamp, expiresAt: timestamp.nullable()
}).strict().superRefine(checkGrant);

const auditId = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/u);
const auditCount = z.number().int().safe().nonnegative(), auditRevision = auditCount.positive();
const policyStage = z.enum(traceStages);
const auditMetadata: z.ZodType<import("@agentcontext/domain").AuditEvent["metadata"], z.ZodTypeDef, unknown> = z.object({
  generation: auditRevision, revision: auditCount,
  role: z.enum(WorkspaceRoles), workspaceType: z.enum(WorkspaceTypes), permission: z.enum(Permissions), reasonCode: z.string().regex(/^[A-Z_]{1,64}$/u),
  previousConnectorAccessMode: z.enum(ConnectorAccessModes), connectorAccessMode: z.enum(ConnectorAccessModes),
  previousAllowIndependentConnectors: z.boolean(), allowIndependentConnectors: z.boolean(), allowIndependentJiraTaskCreation: z.boolean(), previousRequireIndependentReview: z.boolean(), requireIndependentReview: z.boolean(),
  previousPublicationPolicy: PublicationPolicyDto, publicationPolicy: PublicationPolicyDto, reviewPolicy: PublicationPolicyDto,
  reviewerId: auditId, authorId: auditId, revisionId: auditId, selfApproval: z.boolean(), connectorShareStatus: z.enum(["active","revoked"]),
  connectorShareRevision: auditRevision, connectorShareResourceCount: auditCount, connectorAccessRevision: auditRevision,
  setupRevision: auditRevision, configurationRevision: auditRevision, discoveredResourceCount: auditCount,
  previousRegions: z.string().max(100), previousStackRegion: z.string().max(20), previousLogFunctions: z.string().max(519),
  previousOrganisationRole: z.enum(OrganisationRoles), organisationRole: z.enum(OrganisationRoles), previousStatus: z.enum(UserStatuses), status: z.enum(UserStatuses),
  skillId: auditId, skillVersion: auditRevision, selectionRevision: auditRevision,
  templateId: auditId, templateVersion: auditRevision, profileVersionId: auditId, profileVersion: auditRevision,
  datasetId: auditId, datasetVersion: auditRevision, executionStatus: z.enum(ExecutionStatuses), correlationId: auditId, approvalRevision: auditRevision, requesterId: auditId,
  notificationId: auditId, conditionVerdict: z.enum(taskVerdicts), conditionTransition: z.enum(taskConditionTransitions), conditionEpisodeId: auditId,
  taskRunId: auditId, triggerId: auditId, occurrenceId: auditId, executionId: auditId,
  taskRevision: auditRevision, taskGeneration: auditRevision, taskStatus: z.enum(taskStatuses),
  policyStage, policyReason: z.enum(toolPolicyReasons), policyEvaluatedAt: auditCount, operationKey: ToolInvocationIdDto, approvalId: auditId,
  effectId: z.string().regex(/^synthetic-jira-issue-[1-9][0-9]{0,14}$/u), invocationId: ToolInvocationIdDto, attemptId: ToolAttemptIdDto,
  toolVersion: auditRevision, policyEpoch: auditCount, policyRevision: auditRevision, policyId: auditId, policyEffect: z.enum(toolPolicyEffects), toolId: auditId,
  exportFormat: z.enum(reportFormats), guardrailVersion: z.literal(1), evaluatorVersion: z.union([z.literal(1), z.literal(2)])
}).partial().strict().refine(value => safeContent(value, 4096), "Invalid audit metadata")
  .transform(value => Object.fromEntries(Object.entries(value).filter((pair): pair is [string, string | number | boolean] => pair[1] !== undefined)));

export const AuditEventDto = z.object({
  id,
  organisationId: id,
  workspaceId: id.nullable(),
  actorId: id.nullable(),
  action: z.string().min(1).max(128),
  resourceType: z.string().min(1).max(128),
  resourceId: id.nullable(),
  outcome: z.enum(["success", "failure", "denied"]),
  requestId: id,
  timestamp,
  metadata: auditMetadata
}).strict();

export const LoginInput = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128)
}).strict();

export const ChangePasswordInput = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(12).max(128)
}).strict().refine((input) => input.currentPassword !== input.newPassword, {
  path: ["newPassword"], message: "New password must differ from the current password"
});

export const AuthSessionResponse = z.object({
  data: z.object({ user: UserDto, csrfToken: z.string().min(1).max(512), expiresAt: timestamp }).strict()
}).strict();

export const CurrentUserResponse = z.object({ data: UserDto }).strict();

export const CreateWorkspaceInput = z.object({
  name,
  description: z.string().max(1000),
  type: z.enum(WorkspaceTypes),
  connectorAccessMode: z.enum(ConnectorAccessModes).optional()
}).strict();

export const UpdateWorkspaceInput = z.object({
  name,
  description: z.string().max(1000),
  connectorAccessMode: z.enum(ConnectorAccessModes).optional()
}).strict();

export const WorkspaceResponse = z.object({ data: WorkspaceDto }).strict();
export const WorkspaceAccessDto = z.object({
  membershipRole: z.enum(WorkspaceRoles).nullable(),
  canAdminister: z.boolean(),
  canAccessResources: z.boolean(),
  independentConnectorsAllowed: z.boolean(),
  effectivePublicationPolicy: PublicationPolicyDto,
  permissions: z.array(z.enum(Permissions))
}).strict();
export const WorkspaceListItemDto = WorkspaceDto.extend({ access: WorkspaceAccessDto }).strict();
export const WorkspacesResponse = z.object({ data: z.array(WorkspaceListItemDto) }).strict();

export const AddMemberInput = z.object({
  email: z.string().trim().email().max(254),
  role: z.enum(WorkspaceRoles)
}).strict();

export const UpdateMemberInput = z.object({ role: z.enum(WorkspaceRoles) }).strict();
export const MemberDto = z.object({ membership: WorkspaceMembershipDto, user: UserDto }).strict();
export const MembersResponse = z.object({ data: z.array(MemberDto) }).strict();
export const AddMemberResponse = z.object({
  data: MemberDto.extend({ temporaryPassword: z.string().min(12).max(128).optional() }).strict()
}).strict();

export const UsersResponse = z.object({ data: z.array(UserDto) }).strict();
export const UpdateUserInput = z.object({
  displayName: name.optional(),
  status: z.enum(["active", "suspended", "disabled"]).optional(),
  organisationRole: z.enum(OrganisationRoles).optional()
}).strict().refine((value) => Object.keys(value).length > 0, "At least one field is required");
export const ResetCredentialResponse = z.object({ data: z.object({ temporaryPassword: z.string().min(12).max(128) }).strict() }).strict();
export const CreateGrantInput: z.ZodType<GrantInput> = z.object({
  ...grantFields, expiresAt: timestamp.nullable()
}).strict().superRefine(checkGrant);
export const GrantResponse = z.object({ data: ResourceGrantDto }).strict();
export const GrantsResponse = z.object({ data: z.array(ResourceGrantDto) }).strict();
export const EvaluatePermissionInput = z.object({
  userId: id, resourceType: z.enum(ResourceTypes), resourceId: id, action: GrantActionDto
}).strict();
export const DecisionResponse = z.object({
  data: z.object({
    allowed: z.boolean(), reasonCode: z.string(), policyVersion: z.string(),
    validForMs: z.number().int().min(0).max(2000).optional()
  }).strict()
}).strict();
export const PermissionsResponse = z.object({
  data: z.object({
    owner: z.array(z.enum(Permissions)), editor: z.array(z.enum(Permissions)), viewer: z.array(z.enum(Permissions))
  }).strict()
}).strict();
export const AuditQuery = z.object({
  offset: z.coerce.number().int().min(0).max(1000000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  workspaceId: id.optional(), action: z.string().min(1).max(128).optional(),
  outcome: AuditEventDto.shape.outcome.optional(), resourceType: z.string().min(1).max(128).optional(), resourceId: id.optional()
}).strict();
export const AuditEventsResponse = z.object({
  data: z.object({ items: z.array(AuditEventDto), total: z.number().int().nonnegative() }).strict()
}).strict();
export const AuditEventResponse = z.object({ data: AuditEventDto }).strict();
export const GovernanceOverviewResponse = z.object({
  data: z.object({
    activeUsers: z.number().int().nonnegative(), workspaceCount: z.number().int().nonnegative(),
    membershipCount: z.number().int().nonnegative(), grantCount: z.number().int().nonnegative(),
    permissionDenials: z.number().int().nonnegative()
  }).strict()
}).strict();
