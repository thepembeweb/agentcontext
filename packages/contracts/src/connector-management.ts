import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { awsSetupRegions, ConnectorAccessModes, groupLimits, groupUpstreamIdPattern, isExactGroupMember, migrationBlockers, validGroupMembership } from "@agentcontext/domain";

const id = z.string().min(1).max(200);
const upstream = z.string().min(1).max(200).regex(groupUpstreamIdPattern);
const base = z.object({ connectorId: id, providerResourceId: upstream }).strict();
export const GroupMemberDto = z.discriminatedUnion("provider", [
  base.extend({ provider: z.literal("aws"), kind: z.literal("lambda-function"), region: z.enum(awsSetupRegions) }),
  base.extend({ provider: z.literal("github"), kind: z.literal("repository"), region: z.null() }),
  base.extend({ provider: z.literal("jira"), kind: z.literal("project"), region: z.null() }),
  base.extend({ provider: z.literal("confluence"), kind: z.enum(["space","page","page-tree"]), region: z.null() })
]).refine(isExactGroupMember);
const list = z.array(GroupMemberDto).max(groupLimits.members).refine(validGroupMembership);
const rev = z.number().int().nonnegative().safe();
const name = z.string().trim().min(1).max(100), description = z.string().trim().max(1000);
const member = z.object({ member: GroupMemberDto, connectorName: id, name: id, capabilities: z.array(id).min(1).max(16) }).strict();
const group = z.object({ id, organisationId: id, workspaceId: id, name, description, revision: rev, status: z.enum(["active","archived"]),
  createdBy: id, createdAt: TimestampDto, updatedAt: TimestampDto,
  members: z.array(member).max(groupLimits.members).refine(rows => validGroupMembership(rows.map(row => row.member))) }).strict();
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
  groups: z.array(z.object({ id, name, eligibleMembers: z.number().int().positive().max(groupLimits.members),
    mappedDestinations: list, mergedMembers: z.number().int().nonnegative().max(groupLimits.members) }).strict()).max(groupLimits.groups),
  expiresAt: rev, auditId: id.nullable(), groupAction: MigrationAssessmentInput.shape.groupAction, pausedJobs: z.boolean() }).strict();
