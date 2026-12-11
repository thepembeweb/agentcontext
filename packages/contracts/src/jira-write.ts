import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { independentJiraTaskCreation, jiraCreate, jiraProjectId } from "@agentcontext/domain";
import { VersionedReferenceDto } from "./agent-composition";
import { atlassianOperationalBinding, jiraTaskCreationOAuthProfile } from "./atlassian-onboarding";
import { atlassianInstant, atlassianPathId } from "./atlassian-verification";
import { jiraNumericId } from "./jira-reads";
import { ToolAttemptReceiptDto, ToolInvocationIntentDto } from "./tool-invocation";

export const JiraProjectKeyDto = z.string().regex(/^[A-Z][A-Z0-9]{1,15}$/u);
const visibleText = (max: number) => z.string().min(1).max(max)
  .refine(s => s.trim() === s && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s), "Use visible text");
export const JiraCreateInputDto = z.object({
  projectKey: JiraProjectKeyDto, summary: visibleText(120), description: visibleText(600)
}).strict();
export const JiraIssueDto = z.object({
  provider: z.literal("synthetic-jira"), projectId: z.string().max(32), projectKey: JiraProjectKeyDto,
  issueType: z.literal("Task"), issueId: z.string().regex(/^synthetic-jira-issue-[1-9][0-9]{0,14}$/u), issueKey: z.string().max(40),
  createdAt: TimestampDto
}).strict().refine(i => i.projectId === jiraProjectId(i.projectKey) &&
  new RegExp("^" + i.projectKey + "-[1-9][0-9]{0,14}$").test(i.issueKey), "Invalid synthetic issue identity");
const id = VersionedReferenceDto.shape.id, digest = z.string().regex(/^[a-f0-9]{64}$/u);
const independentTool = z.object({
  id: z.literal(independentJiraTaskCreation.tool.id),
  version: z.literal(independentJiraTaskCreation.tool.version)
}).strict();
const projectId = jiraNumericId;
export const IndependentJiraTaskMetadataDto = z.object({ issueTypeId: jiraNumericId, fieldsHash: digest }).strict();
const target = z.object({ binding: atlassianOperationalBinding.extend({ product: z.literal("jira") }).strict(),
  profile: z.literal(jiraTaskCreationOAuthProfile), projectId, configurationId: id,
  organisationPolicyRevision: VersionedReferenceDto.shape.version
}).strict();
const proposalTarget = target.extend({ creation: IndependentJiraTaskMetadataDto.optional() }).strict();
const creationTarget = target.extend({ creation: IndependentJiraTaskMetadataDto }).strict();
export const IndependentJiraTaskApprovalPreviewDto = z.object({
  operation: z.literal("jira-create-issue@2"), parameters: JiraCreateInputDto, issueType: z.literal("Task"),
  provider: z.literal("atlassian-jira"), cloudId: atlassianOperationalBinding.shape.cloudId, projectId, authorityHash: digest,
  creation: IndependentJiraTaskMetadataDto.optional()
}).strict();

const proposal = z.object({ target: proposalTarget, deadline: atlassianInstant }).strict();
export const IndependentJiraTaskProposalDto = proposal.extend({
  fence: ToolAttemptReceiptDto.shape.fence,
  intent: ToolInvocationIntentDto.extend({ tool: independentTool, effect: z.literal(independentJiraTaskCreation.effect),
    maxAttempts: z.literal(1) }).strict(),
  args: JiraCreateInputDto
}).strict();
export const IndependentJiraTaskPreparationDto = z.object({ target, validUntil: atlassianInstant }).strict();
export const IndependentJiraTaskCreationPreparationDto = IndependentJiraTaskPreparationDto.extend({ target: creationTarget }).strict();
export const IndependentJiraTaskReviewDto = proposal.extend({ executionId: id,
  simulationGeneration: ToolAttemptReceiptDto.shape.fence.shape.simulationGeneration, approvalId: id }).strict();
export const IndependentJiraTaskEligibilityDto = proposal.extend({
  receipt: ToolAttemptReceiptDto, approvalId: id, args: JiraCreateInputDto
}).strict();
export const IndependentJiraTaskMutationDto = IndependentJiraTaskEligibilityDto.extend({
  target: creationTarget, receipt: ToolAttemptReceiptDto.extend({ ordinal: z.literal(1) }).strict()
}).strict();
const projectReference = z.object({ id: jiraNumericId }).strict();
const descriptionText = z.object({ type: z.literal("text"), text: JiraCreateInputDto.shape.description }).strict();
const descriptionParagraph = z.object({ type: z.literal("paragraph"), content: z.tuple([descriptionText]) }).strict();
export const JiraTaskCreationOperationDto = z.object({
  operation: z.literal("jira-task-create"), cloudId: atlassianPathId, projectKey: JiraProjectKeyDto,
  body: z.object({ fields: z.object({
    project: projectReference, issuetype: projectReference, summary: JiraCreateInputDto.shape.summary,
    description: z.object({ version: z.literal(1), type: z.literal("doc"), content: z.tuple([descriptionParagraph]) }).strict()
  }).strict() }).strict()
}).strict();
export const IndependentJiraTaskIssueDto = z.object({
  provider: z.literal("atlassian-jira"), projectId, issueTypeId: jiraNumericId, issueId: jiraNumericId,
  issueKey: z.string().regex(/^[A-Z][A-Z0-9]{1,15}-[1-9][0-9]{0,15}$/u)
}).strict();
const mutationIdentity = z.object({ executionId: id, invocationId: ToolAttemptReceiptDto.shape.invocationId }).strict();
export const IndependentJiraTaskOutcomeDto = z.discriminatedUnion("status", [
  mutationIdentity.extend({ status: z.literal("confirmed"), issue: IndependentJiraTaskIssueDto }).strict(),
  mutationIdentity.extend({ status: z.enum(["in-flight", "not-issued", "fresh-approval-required", "rejected", "operator-review-required"]) }).strict()
]);
export const IndependentJiraTaskProviderOutcomeDto = z.discriminatedUnion("status", [
  z.object({ status: z.literal("confirmed"), issue: IndependentJiraTaskIssueDto }).strict(),
  z.object({ status: z.literal("rejected") }).strict(),
  z.object({ status: z.literal("unknown"), code: z.enum(["unobserved", "timeout", "cancelled"]) }).strict()
]);
export const IndependentJiraTaskEligibilityResultDto = IndependentJiraTaskEligibilityDto.omit({ deadline: true }).extend({
  observation: z.literal("eligible"), organisationId: id, workspaceId: id, principalId: id, tool: independentTool,
  capability: z.literal(independentJiraTaskCreation.capability), argumentHash: digest, policyEpoch: z.number().int().nonnegative().safe(),
  observedAt: atlassianInstant, validUntil: atlassianInstant
}).strict();
export type IndependentJiraTaskTarget = z.infer<typeof proposalTarget>;
export type IndependentJiraTaskEligibility = z.infer<typeof IndependentJiraTaskEligibilityDto>;
export type IndependentJiraTaskMutation = z.infer<typeof IndependentJiraTaskMutationDto>;
export type IndependentJiraTaskOutcome = z.infer<typeof IndependentJiraTaskOutcomeDto>;
export type JiraTaskCreationOperation = z.infer<typeof JiraTaskCreationOperationDto>;
export type IndependentJiraTaskProviderOutcome = z.infer<typeof IndependentJiraTaskProviderOutcomeDto>;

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
