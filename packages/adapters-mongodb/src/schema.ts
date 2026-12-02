import { createHash } from "node:crypto";
import { AuditEventDto, GroupMemberDto, KnowledgeSourceDto, MigrationPlanDto, ResourceLibraryDto } from "@agentcontext/contracts";
import { AgentProfileDto, AgentProfileVersionDto } from "@agentcontext/contracts/agent-composition";
import { ConnectorAccessModes, groupLimits, validGroupMembership } from "@agentcontext/domain";
import { z } from "zod";
import { fail } from "./errors";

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
  resources: z.array(resource).min(1).max(groupLimits.choices) }).refine(c =>
    c.resources.every(r => r.member.connectorId === c.id) &&
    new Set(c.resources.map(r => fingerprint(r.member))).size === c.resources.length);
const share = fields.extend({ connectorId: id, status: z.enum(["active","staged","revoked"]) });
const binding = fields.extend({ value: KnowledgeSourceDto }).refine(b => b.id === b.value.id && b.workspaceId === b.value.workspaceId);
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
  workspace_modes: scope.extend({ schemaVersion: version, status: z.enum(["active","archived"]), mode, revision, dependencyRevision: revision,
    generation: z.number().int().nonnegative().safe(), authorityRevision: revision, fence: revision }),
  connector_activations: connector, connector_shares: share, source_bindings: binding,
  profile_bindings: fields.extend({ value: AgentProfileDto }).refine(p => p.id === p.value.id &&
    p.workspaceId === p.value.workspaceId && p.organisationId === p.value.organisationId),
  profile_versions: scope.extend({ schemaVersion: version, value: AgentProfileVersionDto }),
  source_binding_versions: binding, resource_groups: group, resource_group_versions: group,
  migration_reviews: attribution.extend({ schemaVersion: version, operationId: id, fingerprint: hash, createdAt: iso, review: reviewed })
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
  if (fingerprint(value) !== fingerprint(record)) fail("invalid_record");
  return value;
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") return Object.fromEntries(
    Object.entries(value).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([k,v]) => [k,canonical(v)]));
  return value;
}
export function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}
