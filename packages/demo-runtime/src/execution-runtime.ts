import {
  CheckpointNamespaceDto, CreateExecutionInputDto, ExecutionCheckpointDto, ExecutionCheckpointInputDto,
  ExecutionHandlerResultDto, ExecutionQueueMessageDto, ExecutionRecordDto, ModelCallAllowanceDto
} from "@agentcontext/contracts/execution";
import { ModelCallIdDto, ModelResultDto } from "@agentcontext/contracts/model-gateway";
import type { ModelScheduler } from "@agentcontext/ports";

export const executionCodecs = {
  create: CreateExecutionInputDto, record: ExecutionRecordDto,
  message: ExecutionQueueMessageDto, handlerResult: ExecutionHandlerResultDto,
  modelCallId: ModelCallIdDto, allowance: ModelCallAllowanceDto, modelResult: ModelResultDto,
  checkpointNamespace: CheckpointNamespaceDto, checkpoint: ExecutionCheckpointDto, checkpointInput: ExecutionCheckpointInputDto
};

export const systemExecutionScheduler: ModelScheduler = {
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  }
};
