import {
  CreateExecutionInputDto, ExecutionHandlerResultDto, ExecutionQueueMessageDto, ExecutionRecordDto, ModelCallAllowanceDto
} from "@agentcontext/contracts/execution";
import { ModelCallIdDto, ModelResultDto } from "@agentcontext/contracts/model-gateway";
import type { ModelScheduler } from "@agentcontext/ports";

export const executionCodecs = {
  create: CreateExecutionInputDto, record: ExecutionRecordDto,
  message: ExecutionQueueMessageDto, handlerResult: ExecutionHandlerResultDto,
  modelCallId: ModelCallIdDto, allowance: ModelCallAllowanceDto, modelResult: ModelResultDto
};

export const systemExecutionScheduler: ModelScheduler = {
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  }
};
