import {
  CheckpointNamespaceDto, CreateExecutionInputDto, ExecutionCheckpointDto, ExecutionCheckpointInputDto,
  ExecutionHandlerResultDto, ExecutionQueueMessageDto, ExecutionRecordDto, ModelCallAllowanceDto,
  TaskExecutionInputDto, ToolAttemptOutcomeDto, ToolAttemptReceiptDto, ToolInvocationIdDto, ToolInvocationInputDto, ToolOutcomeEvidenceDto
} from "@agentcontext/contracts/execution";
import { ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";
import { ModelCallIdDto, ModelResultDto } from "@agentcontext/contracts/model-gateway";
import type { ModelScheduler } from "@agentcontext/ports";

export const executionCodecs = {
  create: CreateExecutionInputDto, taskCreate: TaskExecutionInputDto, record: ExecutionRecordDto,
  message: ExecutionQueueMessageDto, handlerResult: ExecutionHandlerResultDto,
  modelCallId: ModelCallIdDto, allowance: ModelCallAllowanceDto, modelResult: ModelResultDto,
  checkpointNamespace: CheckpointNamespaceDto, checkpoint: ExecutionCheckpointDto, checkpointInput: ExecutionCheckpointInputDto,
  toolLedger: {
    intentInput: ToolInvocationInputDto, invocationId: ToolInvocationIdDto, tool: ToolDefinitionDto, receipt: ToolAttemptReceiptDto,
    outcome: ToolAttemptOutcomeDto, evidence: ToolOutcomeEvidenceDto
  }
};

export const systemExecutionScheduler: ModelScheduler = {
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  }
};
