import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { atlassianOperationalBinding } from "./atlassian-onboarding";
import { atlassianInstant, atlassianPathId, atlassianProject } from "./atlassian-verification";
import { ToolArgumentsDto, ToolAttemptReceiptDto } from "./tool-invocation";

export const jiraReadLimits = { projects: 64, pageSize: 10, pages: 10, text: 1200, cursor: 2300, requests: 175 } as const;
export const jiraNumericId = z.string().regex(/^[1-9][0-9]{0,31}$/u);
export const jiraIssueReference = z.union([jiraNumericId, z.string().regex(/^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,15}$/u)]);
export const jiraProjectId = atlassianPathId.max(128);
export const jiraPageSize = z.number().int().min(1).max(jiraReadLimits.pageSize);
export const jiraReadOffset = z.number().int().min(0).max(jiraReadLimits.pages * jiraReadLimits.pageSize - 1);
const name = z.string().min(1).max(256);
const cursor = z.string().min(1).max(jiraReadLimits.cursor).regex(/^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/u);
const projectArgs = z.object({ projectId: jiraProjectId }).strict();
const issueArgs = projectArgs.extend({ issue: jiraIssueReference });
const pageArgs = { startAt: jiraReadOffset.optional(), limit: jiraPageSize.optional() };
const issueLabel = z.object({ id: atlassianPathId, name }).strict();
const issue = z.object({
  id: jiraNumericId, key: jiraIssueReference, project: atlassianProject.pick({ id: true, key: true }),
  summary: z.string().min(1).max(512), status: issueLabel, issueType: issueLabel,
  priority: issueLabel.nullable(), assignee: name.nullable(), labels: z.array(z.string().max(255)).max(30),
  createdAt: TimestampDto, updatedAt: TimestampDto
}).strict();
const untrusted = z.literal("untrusted-external");
const visibility = z.object({ type: z.enum(["role", "group"]), identifier: name }).strict();
const comment = z.object({
  id: jiraNumericId, body: z.string().max(jiraReadLimits.text), visibility: visibility.nullable(),
  createdAt: TimestampDto, updatedAt: TimestampDto
}).strict();
const field = z.object({
  id: atlassianPathId, required: z.boolean(), type: name.nullable()
}).strict();
export const jiraSearchFilters = z.object({
  text: z.string().min(1).max(80).regex(/^[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*$/u).optional(),
  limit: jiraPageSize.optional(), cursor: cursor.optional()
}).strict();
const result = { trust: untrusted };
export const jiraReadCatalogue = {
  "jira.projects.list": { args: z.object({}).strict(),
    result: z.object({ ...result, projects: z.array(atlassianProject).max(jiraReadLimits.projects) }).strict() },
  "jira.project.get": { args: projectArgs, result: z.object({ ...result, project: atlassianProject }).strict() },
  "jira.issues.search": { args: jiraSearchFilters,
    result: z.object({ ...result, issues: z.array(issue).max(jiraReadLimits.pageSize), next: cursor.nullable() }).strict() },
  "jira.issue.get": { args: issueArgs,
    result: z.object({ ...result, issue: issue.extend({ description: z.string().max(jiraReadLimits.text).nullable() }) }).strict() },
  "jira.issue.comments.list": { args: issueArgs.extend(pageArgs),
    result: z.object({ ...result, issueId: jiraNumericId, comments: z.array(comment).max(jiraReadLimits.pageSize),
      next: jiraReadOffset.nullable() }).strict() },
  "jira.issue.transitions.list": { args: issueArgs,
    result: z.object({ ...result, issueId: jiraNumericId, transitions: z.array(z.object({
      id: jiraNumericId, name, destination: issueLabel, requiresFields: z.boolean()
    }).strict()).max(64) }).strict() },
  "jira.issue.create-metadata": { args: projectArgs.extend({ issueTypeId: jiraNumericId.optional(), ...pageArgs }),
    result: z.object({ ...result, projectId: jiraProjectId,
      issueTypes: z.array(issueLabel).max(jiraReadLimits.pageSize),
      fields: z.array(field).max(jiraReadLimits.pageSize), next: jiraReadOffset.nullable()
    }).strict() },
  "jira.issue.edit-metadata": { args: issueArgs,
    result: z.object({ ...result, issueId: jiraNumericId, fields: z.array(field).max(64) }).strict() }
} as const;

export type JiraReadId = keyof typeof jiraReadCatalogue;
export const jiraReadVersion = 1;
export const jiraReadCapability = "read";
export const jiraReadId = (id: string): id is JiraReadId => Object.hasOwn(jiraReadCatalogue, id);

const action = atlassianOperationalBinding.extend({
  product: z.literal("jira"), deadline: atlassianInstant,
  requestBudget: z.number().int().min(1).max(jiraReadLimits.requests),
  receipt: ToolAttemptReceiptDto,
  projects: z.array(jiraProjectId).min(1).max(jiraReadLimits.projects)
    .refine(ids => ids.every((id, index) => index === 0 || ids[index - 1]! < id), "Use canonical project order")
}).strict();
// Explicit branches preserve the relationship between the operation and its argument schema.
export const atlassianJiraRead = z.discriminatedUnion("operation", [
  action.extend({ operation: z.literal("jira.projects.list"), args: jiraReadCatalogue["jira.projects.list"].args }),
  action.extend({ operation: z.literal("jira.project.get"), args: jiraReadCatalogue["jira.project.get"].args }),
  action.extend({ operation: z.literal("jira.issues.search"), args: jiraReadCatalogue["jira.issues.search"].args }),
  action.extend({ operation: z.literal("jira.issue.get"), args: jiraReadCatalogue["jira.issue.get"].args }),
  action.extend({ operation: z.literal("jira.issue.comments.list"), args: jiraReadCatalogue["jira.issue.comments.list"].args }),
  action.extend({ operation: z.literal("jira.issue.transitions.list"), args: jiraReadCatalogue["jira.issue.transitions.list"].args }),
  action.extend({ operation: z.literal("jira.issue.create-metadata"), args: jiraReadCatalogue["jira.issue.create-metadata"].args }),
  action.extend({ operation: z.literal("jira.issue.edit-metadata"), args: jiraReadCatalogue["jira.issue.edit-metadata"].args })
]);
export const atlassianJiraReadResult = z.object({
  binding: atlassianOperationalBinding, observedAt: atlassianInstant,
  result: z.union([
    jiraReadCatalogue["jira.projects.list"].result, jiraReadCatalogue["jira.project.get"].result,
    jiraReadCatalogue["jira.issues.search"].result, jiraReadCatalogue["jira.issue.get"].result,
    jiraReadCatalogue["jira.issue.comments.list"].result, jiraReadCatalogue["jira.issue.transitions.list"].result,
    jiraReadCatalogue["jira.issue.create-metadata"].result, jiraReadCatalogue["jira.issue.edit-metadata"].result
  ])
}).strict();
export const atlassianJiraEvidence = atlassianJiraReadResult.extend({ args: ToolArgumentsDto, projects: action.shape.projects });
export type AtlassianJiraRead = z.infer<typeof atlassianJiraRead>;
