import type { AgentContextApiClient } from "@agentcontext/api-client";
import { taskConditionMetrics } from "@agentcontext/contracts";
import { RequestedExecutionLimitsDto } from "@agentcontext/contracts/agent-composition";
import type { TaskOptions } from "./task-configuration";

export type TaskReviewRequest = Parameters<AgentContextApiClient["reviewTask"]>[1];
export type TaskReviewReceipt = Awaited<ReturnType<AgentContextApiClient["reviewTask"]>>;
type TaskChoice = TaskOptions["choices"][number];
type Budgets = TaskReviewReceipt["effectiveBudgets"];
const budgetKeys = Object.keys(RequestedExecutionLimitsDto.shape) as (keyof Budgets)[];

export function taskReviewChoice(options: TaskOptions | undefined, request: TaskReviewRequest) {
  if (options?.generation !== request.generation) return undefined;
  const { trigger } = request.configuration;
  return options.choices.find(choice => choice.agentProfileId === trigger.agentProfileId &&
    choice.agentProfileVersionId === trigger.agentProfileVersionId && choice.selectionRevision === trigger.selectionRevision &&
    choice.consentIds.length === trigger.consentIds.length && trigger.consentIds.every(id => choice.consentIds.includes(id)));
}

export function matchesTaskReview(request: TaskReviewRequest, receipt: TaskReviewReceipt, choice: TaskChoice | undefined,
  workspaceId: string, organisationId?: string) {
  const { composition, executionInput, scope, privateSkill, effectiveBudgets, monitoring } = receipt;
  const { trigger, instructions, requestedBudgets, condition, notificationPolicy } = request.configuration;
  const destination = notificationPolicy.kind === "none" ? null : notificationPolicy.destination.kind;
  const monitored = condition.kind !== "unconditional" || destination !== null;
  const metrics = new Set(taskConditionMetrics(condition));
  return !!choice && scope.connectorId === choice.connectorId && scope.resource === choice.resource && scope.region === choice.region &&
    (monitored ? monitoring?.destination === destination && monitoring.metrics.length === metrics.size &&
      monitoring.metrics.every(metric => metrics.has(metric)) : monitoring === undefined) &&
    composition.workspaceId === workspaceId && (organisationId === undefined || composition.organisationId === organisationId) &&
    composition.agentProfileId === trigger.agentProfileId && composition.agentProfileVersionId === trigger.agentProfileVersionId &&
    composition.connectorBindings.some(binding => binding.connectorId === scope.connectorId &&
      binding.resourceIds.includes(scope.resource) && binding.regions?.includes(scope.region)) &&
    executionInput.agentProfileId === trigger.agentProfileId && executionInput.investigation.question === trigger.investigation.question &&
    executionInput.investigation.taskInstructions === instructions &&
    (privateSkill === null || composition.skills.some(skill => skill.id === privateSkill.id && skill.version === privateSkill.version)) &&
    budgetKeys.every(key => {
      const ceiling = Math.min(requestedBudgets[key] ?? Infinity, composition.executionLimits[key] ?? Infinity);
      const effective = effectiveBudgets[key];
      return effective === undefined ? ceiling === Infinity : effective <= ceiling;
    });
}

export function sameTaskReview(reviewed: TaskReviewReceipt, current: TaskReviewReceipt) {
  // The next instant for an interval can advance while the reviewed configuration stays the same.
  const { nextRunAt: _reviewedRunAt, ...accepted } = reviewed;
  const { nextRunAt: _currentRunAt, ...fresh } = current;
  return JSON.stringify(accepted) === JSON.stringify(fresh);
}
