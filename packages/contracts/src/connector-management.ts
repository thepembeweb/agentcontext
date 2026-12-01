import { z } from "zod";
import { awsRegions, ConnectorAccessModes, groupLimits, memberKey, migrationBlockers } from "@agentcontext/domain";

const id = z.string().min(1).max(200);
const upstream = z.string().min(1).max(200).regex(/^[A-Za-z0-9_.:/-]+$/u).refine(s => !s.includes("://"));
const base = z.object({ connectorId: id, providerResourceId: upstream }).strict();
export const GroupMemberDto = z.discriminatedUnion("provider", [
  base.extend({ provider: z.literal("aws"), kind: z.literal("lambda-function"), region: z.enum(awsRegions) }),
  base.extend({ provider: z.literal("github"), kind: z.literal("repository"), region: z.null() }),
  base.extend({ provider: z.literal("jira"), kind: z.literal("project"), region: z.null() }),
  base.extend({ provider: z.literal("confluence"), kind: z.enum(["space","page","page-tree"]), region: z.null() })
]).refine(m => m.provider === "aws" ? new RegExp("^arn:aws:lambda:" + m.region + ":[0-9]{12}:function:[a-zA-Z0-9_-]{1,64}$","u").test(m.providerResourceId)
  : m.provider === "confluence" ? (m.kind === "page-tree") === m.providerResourceId.startsWith("tree:") : true);
const list = z.array(GroupMemberDto).max(groupLimits.members).refine(rows => new Set(rows.map(memberKey)).size === rows.length);
const rev = z.number().int().nonnegative().safe();
const name = z.string().trim().min(1).max(100), description = z.string().trim().max(1000);
const member = z.object({ member: GroupMemberDto, connectorName: id, name: id, capabilities: z.array(id).min(1).max(16) }).strict();
const group = z.object({ id, organisationId: id, workspaceId: id, name, description, revision: rev, status: z.enum(["active","archived"]),
  createdBy: id, createdAt: z.string().datetime(), updatedAt: z.string().datetime(), members: z.array(member).max(groupLimits.members) }).strict();
export const ResourceLibraryDto = z.object({ generation: rev, canManage: z.boolean(), groups: z.array(group).max(groupLimits.groups),
  choices: z.array(member).max(groupLimits.choices) }).strict();
export const GroupChangeInput = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("create"), generation: rev, name, description, members: list }).strict(),
  z.object({ operation: z.literal("edit"), generation: rev, groupId: id, expectedRevision: rev, name, description, add: list, remove: list,
    discardUnavailable: z.boolean() }).strict(),
  z.object({ operation: z.literal("archive"), generation: rev, groupId: id, expectedRevision: rev }).strict()
]);
export const MigrationAssessmentInput = z.object({ generation: rev, to: z.enum(ConnectorAccessModes), groupAction: z.enum(["map","retain","remove"]) }).strict();
export const MigrationDecisionInput = z.object({ generation: rev, expectedRevision: rev, decision: z.enum(["confirm","cancel"]) }).strict();
export const MigrationPlanDto = z.object({ id, workspaceId: id, generation: rev, revision: rev, from: z.enum(ConnectorAccessModes), to: z.enum(ConnectorAccessModes),
  status: z.enum(["blocked","ready","completed","cancelled"]), blockers: z.array(z.enum(migrationBlockers)).max(migrationBlockers.length),
  mappings: z.array(z.object({ source: GroupMemberDto, destination: GroupMemberDto, capabilities: z.array(id).min(1).max(16) }).strict()).max(groupLimits.mappings),
  profiles: z.array(id).max(groupLimits.mappings), sources: z.array(id).max(groupLimits.mappings),
  groups: z.array(z.object({ id, name, eligibleMembers: z.number().int().positive().max(groupLimits.members) }).strict()).max(groupLimits.groups),
  expiresAt: rev, auditId: id.nullable(), groupAction: MigrationAssessmentInput.shape.groupAction, pausedJobs: z.boolean() }).strict();
