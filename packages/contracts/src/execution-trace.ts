import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { ModelFailureCodes, ToolSideEffects, approvalReasons, approvalStatuses, toolPolicyEffects, toolPolicyReasons, governanceProviders } from "@agentcontext/domain";
import { ExecutionStatuses, ToolInvocationStatuses, traceEvidence, traceLimits, traceStages, writeObservations, gatewayStages } from "@agentcontext/domain/execution";
import { VersionedReferenceDto as ref } from "./agent-composition";
import { ExecutionBudgetDto, ExecutionFailureCodeDto, ToolInvocationIdDto as invocationId, ToolAttemptIdDto as attemptId } from "./execution";
import { ModelAttemptMetadataDto, ModelCallIdDto as id } from "./model-gateway";

const uint = z.number().int().nonnegative().safe(), positive = uint.positive(), at = TimestampDto;
const modelCallId = id, stage = z.enum(traceStages);
export const TraceDetailDto = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("scout-observation"), scoutId: id, observationId: invocationId }).strict(),
  z.object({ kind: z.literal("trigger-dispatch"), triggerId: id, occurrenceId: id, version: positive, auditId: id }).strict(),
  z.object({ kind: z.literal("execution"), state: z.enum([...ExecutionStatuses,"resumed","resume-queued","recovered","cancellation-requested"]),
    revision: positive, approvalId: id.optional(), workerAttempt: uint, fence: positive.optional(), failure: ExecutionFailureCodeDto.optional() }).strict(),
  z.object({ kind: z.literal("stale-worker"), workerId: id, fence: positive }).strict(),
  z.object({ kind: z.literal("audit-unavailable"), invocationId, attemptId, stage }).strict(),
  z.object({ kind: z.literal("delivery"), deliveryId: id, attempt: positive, workerId: id }).strict(),
  z.object({ kind: z.literal("execution-audit"), auditId: id, action: z.enum(["execution:create","execution:transition","execution:cancel"]), status: z.enum(ExecutionStatuses) }).strict(),
  z.object({ kind: z.literal("approval-replay"), approvalId: id, invocationId, attemptId, revision: positive }).strict(),
  z.object({ kind: z.literal("connector-mutation"), connectorId: id, auditId: id, revision: positive, grantId: id.nullable(),
    action: z.enum(["connector:credential:revoke","connector:delegation:revoke","connector:consent:revoke"]) }).strict(),
  z.object({ kind: z.literal("lease"), state: z.enum(["acquired","released"]), workerId: id, leaseId: id, fence: positive }).strict(),
  z.object({ kind: z.literal("checkpoint-read"), checkpointId: id, ordinal: positive, fence: positive }).strict(),
  z.object({ kind: z.literal("checkpoint-rejection"), checkpointId: id, reason: z.enum(["conflict","incompatible","stale_lease","invalid","unavailable","other"]), fence: positive }).strict(),
  z.object({ kind: z.literal("model-budget"), modelCallId, reason: z.literal("insufficient") }).strict(),
  z.object({ kind: z.literal("checkpoint"), checkpointId: id, parentId: id.nullable(), namespace: z.literal(""), ordinal: positive, format: positive, fence: positive }).strict(),
  z.object({ kind: z.literal("model-reservation"), modelCallId, revision: positive, tokens: uint.nullable(), costUsdMicros: uint.nullable() }).strict(),
  z.object({ kind: z.literal("model-settlement"), modelCallId, revision: positive, failure: z.enum(ModelFailureCodes).nullable(), attempts: uint }).strict(),
  z.object({ kind: z.literal("model-entry"), modelCallId, ordinal: positive }).strict(),
  z.object({ kind: z.literal("model-attempt"), modelCallId, result: ModelAttemptMetadataDto }).strict(),
  z.object({ kind: z.literal("model-result"), modelCallId, fingerprint: invocationId, accountingRevision: positive, usageComplete: z.boolean() }).strict(),
  z.object({ kind: z.literal("model-replay"), modelCallId, fingerprint: invocationId }).strict(),
  z.object({ kind: z.literal("proposal"), modelCallId, ordinal: uint, tool: ref.nullable(), outcome: z.enum(["accepted","blocked","invalid","unpinned"]) }).strict(),
  z.object({ kind: z.literal("tool-guardrail"), invocationId, attemptId, ruleVersion: z.literal(1),
    reason: z.enum(["knowledge-withheld","output-withheld","instruction-flagged"]) }).strict(),
  z.object({ kind: z.literal("guardrail"), modelCallId, ruleVersion: z.literal(1), reason: z.enum(["output_withheld","tool_payload_blocked"]), replay: z.boolean() }).strict(),
  z.object({ kind: z.literal("invocation"), invocationId, tool: ref, checkpointId: id, ordinal: uint, modelCallId: modelCallId.nullable(),
    effect: z.enum(ToolSideEffects), connectorId: id.nullable(), fence: positive }).strict(),
  z.object({ kind: z.literal("attempt"), invocationId, attemptId, ordinal: positive, fence: positive, durationMs: uint.nullable(), state: z.enum([...ToolInvocationStatuses,"replayed"]) }).strict(),
  z.object({ kind: z.literal("gateway"), invocationId, attemptId, stage: z.enum(gatewayStages) }).strict(),
  z.object({ kind: z.literal("connector"), invocationId, attemptId, connectorId: id, credentialVersion: positive, accessRevision: uint,
    stage, shareRevision: positive.nullable(), purpose: z.enum(["interactive", "background"]), consentIds: z.array(id).max(32).optional(), delegationIds: z.array(id).max(16), provider: z.enum(governanceProviders), decision: z.enum(["allowed","denied"]) }).strict(),
  z.object({ kind: z.literal("policy"), invocationId, attemptId: attemptId.nullable(), stage, epoch: uint, effect: z.enum(toolPolicyEffects),
    reason: z.enum(toolPolicyReasons), governing: ref.nullable(), evaluatedAt: uint, validUntil: uint.nullable() }).strict(),
  z.object({ kind: z.literal("audit"), auditId: id, invocationId, attemptId, stage, reason: z.string().regex(/^[A-Z_]{1,64}$/u) }).strict(),
  z.object({ kind: z.literal("approval"), approvalId: id, invocationId, attemptId: attemptId.nullable(), auditId: id, revision: positive,
    status: z.enum(approvalStatuses), requestedAt: at, expiresAt: at, resolvedAt: at.nullable(), consumedAt: at.nullable(), reason: z.enum(approvalReasons).nullable() }).strict(),
  z.object({ kind: z.literal("write"), operation: z.enum(writeObservations), operationKey: invocationId, approvalId: id, invocationId, attemptId,
    effectId: z.string().regex(/^synthetic-jira-issue-[1-9][0-9]{0,14}$/u).nullable() }).strict(),
  z.object({ kind: z.literal("result"), stage: z.literal("staged"), fence: positive }).strict()
]);
export const TraceEventDto = z.object({ sequence: positive, occurredAt: at, observedAt: at, evidence: z.enum(traceEvidence), detail: TraceDetailDto }).strict();
export const TraceCursorDto = z.string().min(1).max(640);
export const TracePageDto = z.object({ traceId: TraceCursorDto, organisationId: id, workspaceId: id, executionId: id, generation: positive,
  correlationId: id, principalId: id, profile: ref, profileVersionId: id, graph: ref, providerId: id, modelId: z.string().min(1).max(256),
  status: z.enum(ExecutionStatuses), budget: ExecutionBudgetDto, completeness: z.enum(["in-progress","retained","partial","truncated","unavailable"]),
  events: z.array(TraceEventDto).max(traceLimits.page), floor: uint, head: uint, next: TraceCursorDto.nullable(),
  retainedCounts: z.object({ modelCalls: uint, modelEntries: uint, invocations: uint, providerEntries: uint }).strict(), waitingMs: uint.nullable() }).strict();
export type TracePage = z.infer<typeof TracePageDto>;
