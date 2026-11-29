import { z } from "zod";
import { jiraCreate, jiraProjectId } from "@agentcontext/domain";
import { VersionedReferenceDto } from "./agent-composition";

export const JiraProjectKeyDto = z.string().regex(/^[A-Z][A-Z0-9]{1,15}$/u);
const visibleText = (max: number) => z.string().min(1).max(max)
  .refine(s => s.trim() === s && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s), "Use visible text");
export const JiraCreateInputDto = z.object({
  projectKey: JiraProjectKeyDto, summary: visibleText(120), description: visibleText(600)
}).strict();
export const JiraIssueDto = z.object({
  provider: z.literal("synthetic-jira"), projectId: z.string().max(32), projectKey: JiraProjectKeyDto,
  issueType: z.literal("Task"), issueId: z.string().regex(/^synthetic-jira-issue-[1-9][0-9]{0,14}$/u), issueKey: z.string().max(40),
  createdAt: z.string().datetime()
}).strict().refine(i => i.projectId === jiraProjectId(i.projectKey) &&
  new RegExp("^" + i.projectKey + "-[1-9][0-9]{0,14}$").test(i.issueKey), "Invalid synthetic issue identity");
const id = VersionedReferenceDto.shape.id, digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const JiraEffectDto = z.object({
  binding: z.object({
    provider: z.literal("synthetic-jira"), organisationId: id, workspaceId: id,
    generation: z.number().int().positive().safe(), executionId: id, connectorId: id, projectId: id,
    invocationId: digest, operationKey: digest, argumentHash: digest,
    tool: z.object({ id: z.literal(jiraCreate.tool.id), version: z.literal(jiraCreate.tool.version) }).strict(),
    approvalId: id, attemptId: z.string().regex(/^[a-f0-9]{64}:a[1-9][0-9]{0,15}$/u)
  }).strict(),
  issue: JiraIssueDto
}).strict().refine(e => e.binding.projectId === e.issue.projectId && e.binding.attemptId.startsWith(e.binding.invocationId + ":a"));
export const JiraTaskAckDto = z.object({ complete: z.literal(true) }).strict();
export const JiraTaskRequestDto = z.object({ question: z.literal("Create a follow-up task for the checkout investigation.") }).strict();
export const JiraToolResultDto = z.object({ issue: JiraIssueDto, reconciled: z.boolean() }).strict();
export type JiraTaskResult = z.infer<typeof JiraTaskResultDto>;
export const JiraTaskResultDto = z.object({
  kind: z.literal("jira-task"), executionId: id,
  reconciled: z.boolean(), issue: JiraIssueDto
}).strict();
