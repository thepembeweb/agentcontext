import { TimestampDto } from "@agentcontext/contracts/timestamp";
import { z } from "zod";
import { awsProjectionSeal } from "./aws-projection";
import { githubEvidenceSeal } from "./github-evidence";
import { ArchetypeDefinitionDto, SkillDefinitionDto, ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";
import { ExecutionEventDto, TraceEventDto, ApprovalBindingDto, ApprovalSummaryDto, ApprovalSuspensionDto, ResolveApprovalDto, WorkspaceMembershipDto, ToolPermissionPolicyDto, ToolPolicyRetirementDto } from "@agentcontext/contracts";
import { ModelCallIdDto, ModelAttemptMetadataDto, ModelJsonDto, ModelResultDto } from "@agentcontext/contracts/model-gateway";
import { CheckpointJsonDto, ExecutionCheckpointDto, ExecutionLeaseDto, ExecutionRecordDto, ModelCallAllowanceDto,
  ToolInvocationRecordDto, ToolAttemptReceiptDto, ToolAttemptOutcomeDto, ToolOutcomeEvidenceDto } from "@agentcontext/contracts/execution";
import { ModelFailureCodes, validApprovalRecord } from "@agentcontext/domain";

const id = z.string().min(1).max(128);
const count = z.number().int().nonnegative().safe();
const positive = count.positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const time = TimestampDto;
const tenant = z.object({ schemaVersion: z.literal(1), organisationId: id, workspaceId: id }).strict();
const scoped = tenant.extend({ executionId: id, simulationGeneration: positive });
const owner = scoped.extend({ principalId: id, sessionId: id });
const settlement = z.object({ failure: z.enum(ModelFailureCodes).nullable(), attempts: z.array(z.object({
  attempt: positive, tokens: count.nullable(), costUsdMicros: count.nullable()
}).strict()).max(256) }).strict().refine(s => s.attempts.every((a,i) => a.attempt === i+1));
const checkedJson = ModelJsonDto.pipe(CheckpointJsonDto);
export const pendingWrite = z.object({ taskId: id, taskPath: z.string().max(512), index: z.number().int().min(-4).max(255),
  channel: z.string().min(1).max(256), value: CheckpointJsonDto }).strict();

export const executionSchemas = {
  exec_definitions: tenant.extend({ kind: z.enum(["archetype","skill","tool"]),
    value: z.union([ArchetypeDefinitionDto,SkillDefinitionDto,ToolDefinitionDto]) }).refine(r =>
    (r.kind === "archetype" ? ArchetypeDefinitionDto : r.kind === "skill" ? SkillDefinitionDto : ToolDefinitionDto).safeParse(r.value).success),
  exec_records: owner.extend({ value: ExecutionRecordDto, eventHead: positive, traceHead: count, epoch: count,
    protectedToolFence: z.boolean().optional(),
    foreground: z.literal(true).optional(),
    recovery: z.object({ dueMs: count,attempts: count,failures: count,claimId: id.nullable(),expiryMs: count.nullable(),
      lastMs: count.optional(),outcome: z.enum(["waiting-human","waiting-tool","pending","gap","unproven","busy"]).optional() }).strict().optional(),
    lease: ExecutionLeaseDto.nullable(), claimed: z.boolean(), deadlineMs: count.nullable(), firstClaimMs: count.nullable(),
    authorityRevision: positive, authorityUntil: count, dependencyPin: digest.nullable().optional(), authorityRole: WorkspaceMembershipDto.shape.role.nullable(),
    logicalTools: count, attempts: count, retries: count, modelCalls: count, hasInput: z.boolean(), suspension: ApprovalSuspensionDto.nullable(), plannedResumes: count
  }).refine(r => r.executionId === r.value.id && r.principalId === r.value.principalId && r.workspaceId === r.value.workspaceId &&
    r.organisationId === r.value.organisationId && r.simulationGeneration === r.value.simulationGeneration &&
    (!r.value.background || r.sessionId === r.value.background.principalId) &&
    (!r.lease || r.lease.executionId === r.executionId && r.lease.simulationGeneration === r.simulationGeneration && r.lease.fencingToken === r.epoch) &&
    (!r.claimed || r.lease !== null) && (r.firstClaimMs === null ? r.deadlineMs === null : r.deadlineMs === r.firstClaimMs+r.value.effectiveLimits.maxDurationMs)),
  exec_starts: scoped.extend({ principalId: id, key: id, fingerprint: digest }),
  exec_content: scoped.extend({ kind: z.enum(["input","result"]), epoch: count, value: checkedJson }),
  exec_events: scoped.extend({ revision: positive, value: ExecutionEventDto }).refine(r =>
    r.value.executionId === r.executionId && r.value.generation === r.simulationGeneration),
  exec_checkpoints: scoped.extend({ contentHash: digest, value: ExecutionCheckpointDto }).refine(r =>
    r.value.executionId === r.executionId && r.value.threadId === r.executionId && r.value.organisationId === r.organisationId &&
    r.value.workspaceId === r.workspaceId && r.value.simulationGeneration === r.simulationGeneration),
  exec_pending: scoped.extend({ namespace: z.literal(""), checkpointId: id, write: pendingWrite }),
  exec_models: scoped.extend({ callId: ModelCallIdDto, ordinal: positive, allowance: ModelCallAllowanceDto, epoch: positive,
    originalFence: ToolAttemptReceiptDto.shape.fence,issueDigest: digest.optional(),
    accounting: z.object({ attempts: z.array(ModelAttemptMetadataDto).max(11),usageComplete: z.boolean() }).strict().optional(),
    issuedAt: time.nullable(), requestHash: digest.nullable(), settlement: settlement.nullable()
  }).refine(r => r.originalFence.executionId === r.executionId && r.originalFence.simulationGeneration === r.simulationGeneration &&
    r.originalFence.fencingToken === r.epoch && (r.issuedAt === null) === (r.requestHash === null) &&
    (r.issuedAt === null) === (r.issueDigest === undefined) && (r.settlement === null) === (r.accounting === undefined)),
  exec_model_results: scoped.extend({ callId: ModelCallIdDto, requestHash: digest, value: ModelResultDto })
    .refine(r => r.value.metadata?.modelCallId === r.callId && r.value.metadata.executionId === r.executionId),
  exec_invocations: scoped.extend({ credentialPin: digest.optional(),value: ToolInvocationRecordDto.omit({ attempts: true }) }).refine(r =>
    r.value.executionId === r.executionId && r.value.organisationId === r.organisationId && r.value.workspaceId === r.workspaceId && r.value.simulationGeneration === r.simulationGeneration),
  exec_attempts: scoped.extend({ value: ToolInvocationRecordDto.shape.attempts.element, issuedAt: time.nullable(),
    githubReadPin: z.object({ authorityPin: digest,credentialRevision: positive }).strict().optional(),
    issueDigest: digest.optional(), issueBinding: digest.optional(),
    protectedProjection: z.object({ digest,expiresAt: z.number().int().positive().safe() }).strict().optional(), outcome: ToolAttemptOutcomeDto.nullable(), reconciliation: ToolAttemptOutcomeDto.nullable(), late: ToolOutcomeEvidenceDto.nullable() }).refine(r =>
      (r.issuedAt === null) === (r.issueDigest === undefined) && (r.issuedAt === null) === (r.issueBinding === undefined)),
  exec_evidence: scoped.extend({ invocationId: id, attemptId: id, ref: z.string().max(256), argumentHash: digest, value: checkedJson,
    awsProjection: awsProjectionSeal.optional(), githubSeal: githubEvidenceSeal.optional() }),
  exec_approvals: scoped.extend({ value: ApprovalSummaryDto.extend({ binding: ApprovalBindingDto, epoch: count,
    minimumRole: WorkspaceMembershipDto.shape.role, resolution: ResolveApprovalDto.extend({ actorId: id, at: time }).nullable(),
    consumption: z.object({ receipt: ToolAttemptReceiptDto, at: time }).strict().nullable() }).refine(validApprovalRecord) })
    .refine(r => r.value.binding.executionId === r.executionId && r.value.binding.generation === r.simulationGeneration &&
      r.value.binding.organisationId === r.organisationId && r.value.binding.workspaceId === r.workspaceId),
  exec_policies: tenant.extend({ epoch: positive, value: z.union([ToolPermissionPolicyDto,ToolPolicyRetirementDto]) }),
  exec_policy_current: tenant.extend({ epoch: positive,value: ToolPermissionPolicyDto })
    .refine(r => r.value.organisationId === r.organisationId && r.value.workspaceId === r.workspaceId),
  exec_traces: scoped.extend({ value: TraceEventDto }),
  exec_continuity: owner.extend({ operationId: id, pinHash: digest, start: positive, watermark: positive,
    scanned: positive, outcome: z.enum(["pending","complete","interrupted","unproven","gap"]) })
    .refine(r => r.start <= r.scanned && r.scanned <= r.watermark)
};

const scopeFields = ["organisationId","workspaceId","simulationGeneration","executionId"];
function index(collection: keyof typeof executionSchemas, name: string, keys: string[], unique = true) {
  return { collection, name, keys, unique };
}
export const executionIndexes = [
  index("exec_definitions","controlled_definition",["organisationId","workspaceId","kind","value.id","value.version"]),
  index("exec_records","execution_identity",["executionId"]),
  index("exec_records","workspace_executions",["organisationId","workspaceId","simulationGeneration","principalId","executionId"],false),
  index("exec_records","execution_recovery",["organisationId","workspaceId","simulationGeneration","value.status","lease.expiresAt"],false),
  index("exec_starts","admission_operation",["organisationId","workspaceId","simulationGeneration","principalId","key"]),
  index("exec_content","protected_content",[...scopeFields,"kind","epoch"]),
  index("exec_events","execution_sequence",[...scopeFields,"value.sequence"]),
  index("exec_checkpoints","checkpoint_identity",[...scopeFields,"value.namespace","value.id"]),
  index("exec_checkpoints","checkpoint_sequence",[...scopeFields,"value.namespace","value.sequence"]),
  index("exec_checkpoints","checkpoint_child",[...scopeFields,"value.namespace","value.parentId"]),
  index("exec_pending","checkpoint_write",[...scopeFields,"namespace","checkpointId","write.taskId","write.index"]),
  index("exec_models","logical_call",[...scopeFields,"callId"]),
  index("exec_model_results","model_outcome",[...scopeFields,"callId"]),
  index("exec_invocations","logical_invocation",[...scopeFields,"value.invocationId"]),
  index("exec_invocations","checkpoint_invocations",[...scopeFields,"value.checkpointId"],false),
  index("exec_attempts","invocation_attempt",[...scopeFields,"value.invocationId","value.ordinal"]),
  index("exec_evidence","protected_tool_reference",[...scopeFields,"ref"]),
  index("exec_approvals","approval_identity",[...scopeFields,"value.id"]),
  index("exec_approvals","approval_proposal",[...scopeFields,"value.binding.invocationId"]),
  index("exec_traces","trace_sequence",[...scopeFields,"value.sequence"]),
  index("exec_policies","tool_policy_version",["organisationId","workspaceId","value.id","value.revision"]),
  index("exec_policies","tool_policy_epoch",["organisationId","workspaceId","epoch"]),
  index("exec_policy_current","active_tool_policy",["organisationId","workspaceId","value.id"]),
  index("exec_continuity","authority_progress",[...scopeFields,"operationId"])
];
