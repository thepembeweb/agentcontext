import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { executionActivity, executionCursor, executionReplayLimit } from "@agentcontext/domain/execution";
import { ExecutionRecordFields, ExecutionFailureCodeDto, CreateExecutionInputDto } from "./execution";
import { LambdaMonitoringInputDto } from "./lambda-scout";
import { ProtectedInvestigationInputDto } from "./investigation";
import { JiraTaskRequestDto } from "./jira-write";
import { KnowledgeQuestionDto } from "./knowledge-assistant";

export { executionCursor } from "@agentcontext/domain/execution";
const identifier = z.string().min(1).max(128);
const sequence = z.number().int().nonnegative().safe();
export const CursorDto = z.string().min(1).max(180);
export const ExecutionEventDto = z
  .object({
    executionId: identifier,
    generation: sequence,
    sequence: sequence.positive(),
    eventId: CursorDto,
    occurredAt: TimestampDto,
    type: z.enum(executionActivity),
    ordinal: sequence.nullable()
  })
  .strict()
  .refine(
    (e) => e.generation > 0 && e.eventId === executionCursor(e.executionId, e.generation, e.sequence),
    "Invalid event identity"
  );
export const RunSummaryDto = ExecutionRecordFields
  .pick({
    id: true,
    agentProfileId: true,
    simulationGeneration: true,
    status: true,
    revision: true,
    createdAt: true,
    startedAt: true,
    completedAt: true,
    cancellationRequestedAt: true,
    workerAttempts: true,
    budget: true
  })
  .extend({
    profileVersion: sequence.positive(),
    kind: z.enum(["investigation", "knowledgeQuestion","jiraTask","monitoring","repositoryQuestion"]),
    failureCode: ExecutionFailureCodeDto.nullable()
  })
  .strict();
export const RunPageDto = z
  .object({
    run: RunSummaryDto,
    events: z.array(ExecutionEventDto).max(executionReplayLimit),
    reset: z.boolean(),
    floor: sequence,
    more: z.boolean()
  })
  .strict()
  .refine(
    (page) =>
      (!page.more || page.events.length > 0) &&
      page.events.every(
        (e, i) =>
          e.executionId === page.run.id &&
          e.generation === page.run.simulationGeneration &&
          e.sequence > page.floor &&
          (i === 0 ? !page.reset || e.sequence === page.floor + 1 : e.sequence === page.events[i - 1]!.sequence + 1)
      ),
    "Invalid execution replay page"
  );
export const RunStartDto = z.union([
  CreateExecutionInputDto.omit({ investigation: true, knowledgeQuestion: true, jiraTask: true }).required({ repositoryQuestion: true, idempotencyKey: true }),
  CreateExecutionInputDto.omit({ repositoryQuestion: true, knowledgeQuestion: true, jiraTask:true }).required({ investigation: true, idempotencyKey: true }),
  CreateExecutionInputDto.omit({ repositoryQuestion: true, investigation:true, knowledgeQuestion:true }).required({jiraTask:true,idempotencyKey:true}),
  CreateExecutionInputDto.omit({ repositoryQuestion: true, investigation: true, jiraTask:true }).required({ knowledgeQuestion: true, idempotencyKey: true })
]);
export const RunInputDto = z.union([...ProtectedInvestigationInputDto.options, KnowledgeQuestionDto,JiraTaskRequestDto,LambdaMonitoringInputDto]);
export type RunPage = z.infer<typeof RunPageDto>;
export type RunSummary = z.infer<typeof RunSummaryDto>;
