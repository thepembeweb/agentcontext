import { materialRecord } from "./secret-format";
import { vaultConfiguration,vaultFenceRecord } from "./vault-format";
import { credentialSchemas, verifiedTargets } from "./credential-schema";
import { fingerprint } from "./fingerprint";
export { fingerprint } from "./fingerprint";
import { AuditEventDto, GroupMemberDto, KnowledgeSourceDto, MigrationPlanDto, OrganisationDto, ResourceGrantDto,
  ResourceLibraryDto, SessionDto, UserDto, WorkspaceDto, WorkspaceMembershipDto } from "@agentcontext/contracts";
import { AgentProfileDto, AgentProfileVersionDto } from "@agentcontext/contracts/agent-composition";
import { ConnectorAccessModes, groupLimits, validGroupMembership } from "@agentcontext/domain";
import { z } from "zod";
import { fail } from "./errors";
import { executionSchemas } from "./execution-schema";
import { knowledgeSchemas,validKnowledgeRecord } from "./knowledge-schema";
import { retrievalSchemas } from "./retrieval-schema";
import { outboxSchema } from "./outbox-schema";
import { taskSchemas } from "./task-schema";
import { awsAttemptRecord, awsSetupSchemas } from "./aws-setup-schema";
import { githubSetupSchemas } from "./github-setup-schema";
import { atlassianSetupSchemas } from "./atlassian-setup-schema";
import { githubId, githubRepositoryIds } from "@agentcontext/contracts/github-setup";
import { githubObjectId } from "@agentcontext/contracts/github-reads";

export const id = z.string().min(1).max(200);
export const revision = z.number().int().positive().safe();
export const scope = z.object({ organisationId: id, workspaceId: id }).strict();
export const attribution = scope.extend({ principalId: id, sessionId: id });
export type Scope = z.infer<typeof scope>;
export type Attribution = z.infer<typeof attribution>;
const version = z.literal(1);
const mode = z.enum(ConnectorAccessModes);
const iso = z.string().datetime();
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const fields = scope.extend({ schemaVersion: version, id, revision });
export const groupValue = ResourceLibraryDto.shape.groups.element.extend({
  members: z.array(GroupMemberDto).max(groupLimits.members).refine(validGroupMembership), revision
});
const group = groupValue.extend({ schemaVersion: version });
const resource = z.object({ member: GroupMemberDto, capabilities: z.array(id).min(1).max(16) }).strict();
const connector = fields.extend({ mode, originId: id, status: z.enum(["active","staged","retired"]),
  githubEnrollment: hash.optional(),
  resources: z.array(resource).min(1).max(groupLimits.choices) }).refine(c =>
    c.resources.every(r => r.member.connectorId === c.id) &&
    (!c.githubEnrollment || c.resources.every(r => r.member.provider === "github" &&
      githubId.safeParse(Number(r.member.providerResourceId)).success &&
      String(Number(r.member.providerResourceId)) === r.member.providerResourceId &&
      r.capabilities.length === 1 && r.capabilities[0] === "read")) &&
    new Set(c.resources.map(r => fingerprint(r.member))).size === c.resources.length);
const share = fields.extend({ connectorId: id, status: z.enum(["active","staged","revoked"]),
  targets: verifiedTargets.optional(), githubRepositoryIds: githubRepositoryIds.optional() })
  .refine(row => row.targets === undefined || row.githubRepositoryIds === undefined);
const binding = fields.extend({ value: KnowledgeSourceDto }).refine(b => b.id === b.value.id && b.workspaceId === b.value.workspaceId);
const sourceBinding = fields.extend({ value: KnowledgeSourceDto, githubAcquisition: z.object({
  id: hash, principalId: id, sessionId: id, sourceRevision: revision, configurationDigest: hash,
  iamRevision: revision, authorityRevision: revision, dependencyRevision: revision,
  scopeDigest: hash, connectorId: id, repositoryId: githubId, ownerId: githubId, commitSha: githubObjectId,
  batchDigest: hash, acquiredAt: z.number().int().nonnegative().safe(), validUntil: z.number().int().positive().safe(),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u)
}).strict().optional() }).refine(b => b.id === b.value.id && b.workspaceId === b.value.workspaceId);
const stamp = z.object({ id, revision }).strict();
const stamps = z.array(stamp).max(groupLimits.choices).refine(a => new Set(a.map(x=>x.id)).size === a.length);
export const reviewed = attribution.extend({ plan: MigrationPlanDto, workspaceRevision: revision,
  dependencyRevision: revision, authorityRevision: revision, connectors: stamps, shares: stamps, sources: stamps, groups: stamps,
  profiles: stamps, profileVersions: z.array(AgentProfileVersionDto).max(groupLimits.mappings)
}).refine(r => r.plan.workspaceId === r.workspaceId && r.plan.status === "ready" && r.plan.from !== r.plan.to &&
  r.plan.revision === 1 && r.plan.auditId === null && r.plan.blockers.length === 0);
export type Reviewed = z.infer<typeof reviewed>;
const terminal = attribution.extend({ schemaVersion: version, operationId: id, operationType: z.literal("connector-migration:commit"),
  fingerprint: hash, requestId: id, createdAt: iso, completedAt: iso, recoverUntil: z.number().safe().int(),
  result: MigrationPlanDto.refine(p => p.status === "completed" && p.auditId !== null && !p.groups.length && !p.mappings.length && !p.sources.length && !p.profiles.length)
}).refine(r => r.result.id === r.operationId && r.result.workspaceId === r.workspaceId);

export const schemas = {
  ...awsSetupSchemas,
  ...taskSchemas,
  ...githubSetupSchemas,
  ...atlassianSetupSchemas,
  secret_material: materialRecord,
  secret_vault: vaultConfiguration,
  secret_vault_fence: vaultFenceRecord,
  ...credentialSchemas,
  ...executionSchemas,
  ...knowledgeSchemas,
  ...retrievalSchemas,
  exec_outbox: outboxSchema,
  iam_organisations: OrganisationDto.extend({ schemaVersion: version, singleton: z.literal("organisation"), revision, fence: revision }),
  iam_accounts: UserDto.extend({ schemaVersion: version }).refine(u => u.email === u.email.trim().toLowerCase()),
  iam_credentials: z.object({ schemaVersion: version, organisationId: id, userId: id, credentialVersion: revision,
    passwordChangedAt: iso, passwordHash: z.string().regex(/^scrypt\$32768\$8\$3\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/u) }).strict(),
  iam_sessions: SessionDto.extend({ schemaVersion: version, organisationId: id, credentialVersion: revision,
    secretHash: z.string().regex(/^[A-Za-z0-9_-]{43}$/u), csrfSecretHash: z.string().regex(/^[A-Za-z0-9_-]{43}$/u) })
    .refine(s => s.createdAt < s.expiresAt && s.lastActivityAt >= s.createdAt && (!s.revokedAt || s.revokedAt >= s.createdAt)),
  iam_workspaces: WorkspaceDto.omit({ connectorAccessMode: true, status: true }).extend({ schemaVersion: version, nameKey: z.string() })
    .refine(w => w.nameKey === w.name.toLowerCase()),
  iam_memberships: WorkspaceMembershipDto.extend({ schemaVersion: version, organisationId: id }),
  iam_grants: scope.extend({ schemaVersion: version, id, value: ResourceGrantDto }).refine(g =>
    g.workspaceId === g.value.workspaceId && g.id === g.value.id),
  iam_throttle: z.object({ schemaVersion: version, organisationId: id, bucket: z.string().regex(/^[0-9a-f]{3}$/u),
    entries: z.array(z.object({ key: hash, start: z.number().int().safe(), attempts: z.number().int().min(1).max(5) }).strict()).max(32) }).strict(),
  iam_changes: z.object({ schemaVersion: version, organisationId: id, revision, previousRevision: z.number().int().nonnegative().safe(),
    workspaceId: id.nullable(), principalId: id.nullable(), sessionId: id.nullable(), subjectRole: id.nullable(),
    resourceType: id, resourceId: id.nullable(), actions: z.array(id), operation: id, actorId: id.nullable(), timestamp: iso, auditId: id,
    previousRole: WorkspaceMembershipDto.shape.role.nullable(), nextRole: WorkspaceMembershipDto.shape.role.nullable(),
    grantEffect: z.enum(["allow","deny"]).nullable(), grantExpiresAt: iso.nullable(),
    connectorPolicyChange: z.object({ previous: OrganisationDto.shape.connectorPolicy, next: OrganisationDto.shape.connectorPolicy }).strict().optional() }).strict(),
  iam_receipts: z.object({ schemaVersion: version, organisationId: id, principalId: id, sessionId: id.nullable(), operationId: id,
    operation: id, fingerprint: hash, resourceId: id, timestamp: iso, awsVerification: awsAttemptRecord.optional() }).strict()
    .refine(r => (r.operation === "managed-aws-verification") === !!r.awsVerification),
  workspace_modes: scope.extend({ schemaVersion: version, status: z.enum(["active","archived"]), mode, revision, dependencyRevision: revision,
    generation: z.number().int().nonnegative().safe(), authorityRevision: revision, fence: revision }),
  connector_activations: connector, connector_shares: share, source_bindings: sourceBinding,
  profile_bindings: fields.extend({ value: AgentProfileDto }).refine(p => p.id === p.value.id &&
    p.workspaceId === p.value.workspaceId && p.organisationId === p.value.organisationId),
  profile_versions: scope.extend({ schemaVersion: version, value: AgentProfileVersionDto }),
  source_binding_versions: binding, resource_groups: group, resource_group_versions: group,
  migration_reviews: attribution.extend({ schemaVersion: version, operationId: id, fingerprint: hash, createdAt: iso, review: reviewed,
    organisationRevision: revision.optional() })
    .refine(r => r.operationId === r.review.plan.id && r.fingerprint === fingerprint(r.review) &&
      Object.entries(attribution.shape).every(([key]) => r[key as keyof Attribution] === r.review[key as keyof Attribution])),
  operation_receipts: terminal, audit_events: AuditEventDto.extend({ schemaVersion: version })
};
export type CollectionName = keyof typeof schemas;
export type Row<K extends CollectionName> = z.output<(typeof schemas)[K]>;
export function parse<T extends z.ZodTypeAny>(codec: T, value: unknown): z.output<T> {
  const result = codec.safeParse(value);
  if (!result.success) fail("invalid_record");
  return result.data;
}
export function decode<K extends CollectionName>(name: K, doc: unknown): Row<K> {
  if (!doc || typeof doc !== "object" || !("schemaVersion" in doc)) fail("invalid_record");
  if (doc.schemaVersion !== 1) fail("unsupported_schema");
  const { _id: _internal, ...record } = doc as Record<string,unknown>;
  const value = parse(schemas[name],record);
  if (fingerprint(value) !== fingerprint(record) || !validKnowledgeRecord(name,record)) fail("invalid_record");
  return value;
}
