import { deepStrictEqual, equal, notEqual } from "node:assert/strict";
import { test } from "node:test";
import { AgentTaskInspectionDto, TaskOptionsDto, TaskReviewDto, TaskReviewReceiptDto } from "@agentcontext/contracts";
import { reviewedTaskOperation, taskConfirmationRequest } from "./task-confirmation";
import { replacementCandidate, replacementPublication } from "./task-replacement";
import { matchesTaskReview, sameTaskReview, taskReviewChoice } from "./task-review";

const scope = { connectorId: "connector", resource: "checkout", region: "eu-west-1" };
const pin = { agentProfileId: "agent", agentProfileVersionId: "agent-v2", selectionRevision: 3, consentIds: ["consent"] };
const budgets = { maxSteps: 10, maxToolInvocations: 4, maxDurationMs: 1000, maxRetries: 0 };
const question = "What is the configuration of checkout?";
const instructions = "Review Lambda memory settings.";
const request = TaskReviewDto.parse({ generation: 7, configuration: { name: "Checkout Lambda", instructions,
  trigger: { ...pin, schedule: { kind: "interval", minutes: 15 }, investigation: { question } },
  requestedBudgets: budgets, condition: { kind: "unconditional" }, notificationPolicy: { kind: "none" }, stopRule: { kind: "schedule" } } });
const options = TaskOptionsDto.parse({ generation: 7, choices: [{ ...pin, ...scope, name: "Lambda" }] });
const timestamp = "2026-01-16T06:00:00.000Z";
const privateSkill = { id: "private-skill", version: 1 };
const receipt = TaskReviewReceiptDto.parse({ nextRunAt: timestamp, effectiveBudgets: budgets, scope, privateSkill,
  executionInput: { agentProfileId: pin.agentProfileId, investigation: { question, taskInstructions: instructions } },
  composition: { schemaVersion: 1, organisationId: "org", workspaceId: "workspace", agentProfileId: pin.agentProfileId,
    agentProfileVersionId: pin.agentProfileVersionId, agentProfileVersion: 2, graph: { id: "graph", version: 2 },
    archetype: { id: "investigator", version: 1 }, skills: [privateSkill], tools: [], policyReferences: [], knowledgeScopes: [],
    executionLimits: budgets, modelConfiguration: { modelId: "demo", providerId: "scripted", maxOutputTokens: 32 },
    connectorBindings: [{ connectorId: scope.connectorId, mode: "managed", regions: [scope.region], resourceIds: [scope.resource],
      requiredCapabilities: ["lambda:configuration"] }] } });
const scopeKey = JSON.stringify(["org", "workspace", "owner", pin.agentProfileId]);
const task = AgentTaskInspectionDto.parse({ generation: 7, id: "task", organisationId: "org", workspaceId: "workspace",
  ownerId: "owner", executionPrincipalId: "owner", triggerId: "trigger", currentVersionId: "task-v1", revision: 2, status: "paused",
  reason: null, createdAt: timestamp, updatedAt: timestamp, nextRunAt: null, lastRunAt: null, actions: ["version"],
  version: { id: "task-v1", taskId: "task", ordinal: 1, triggerId: "trigger", triggerVersion: 1,
    configuration: request.configuration, composition: receipt.composition, createdBy: "owner", createdAt: timestamp,
    scope, effectiveBudgets: budgets, privateSkill } });

test("confirmation modes have distinct keys and identical restored intents keep their keys", async () => {
  const operation = await reviewedTaskOperation(request, scopeKey);
  const restored = await reviewedTaskOperation(structuredClone(request), scopeKey, structuredClone(operation));
  const active = taskConfirmationRequest(request, operation, true);
  const draft = taskConfirmationRequest(request, operation, false);
  notEqual(active.operationId, draft.operationId);
  deepStrictEqual(taskConfirmationRequest(request, restored, true), active);
  deepStrictEqual(taskConfirmationRequest(request, restored, false), draft);
  equal(active.activate, true);
  equal(draft.activate, false);
});

test("changed configuration, generation, or conversation scope gets a fresh review seed", async () => {
  const old = await reviewedTaskOperation(request, scopeKey);
  for (const [candidate, scope] of [
    [{ ...request, configuration: { ...request.configuration, instructions: "Review Lambda timeouts." } }, scopeKey],
    [{ ...request, generation: request.generation + 1 }, scopeKey],
    [request, JSON.stringify(["org", "workspace", "another-owner", pin.agentProfileId])]
  ] as const) notEqual((await reviewedTaskOperation(candidate, scope, old)).seed, old.seed);
});

test("replacement publication returns only the captured, canonically reviewed body", () => {
  const editorInput = structuredClone(request.configuration);
  const review = { ...replacementCandidate(task, editorInput), receipt };
  editorInput.instructions = "Review timeout settings instead.";
  equal(replacementPublication(review, task, options), review.body);
  deepStrictEqual(review.body.configuration, request.configuration);
  equal(replacementPublication(undefined, task, options), undefined);
  equal(replacementPublication({ ...replacementCandidate(task, editorInput), receipt }, task, options), undefined);
});

test("replacement review retires with task identity, revision, version, generation, lifecycle or scope", () => {
  const review = { ...replacementCandidate(task, request.configuration), receipt };
  for (const change of [{ id: "other-task" }, { ownerId: "other-owner" }, { organisationId: "other-org" }, { workspaceId: "other-workspace" },
    { revision: 3 }, { currentVersionId: "task-v2" }, { generation: 8 }, { status: "active" as const }, { actions: [] }, { version: null }]) {
    equal(replacementPublication(review, { ...task, ...change }, options), undefined);
  }
  equal(replacementPublication(review, task, { ...options, choices: [] }), undefined);
  equal(replacementPublication(review, task, { ...options, generation: 8 }), undefined);
});

test("authoritative review binds the exact input, profile, connector scope, budget ceilings and skill pin", () => {
  const choice = taskReviewChoice(options, request);
  equal(matchesTaskReview(request, receipt, choice, task.workspaceId, task.organisationId), true);
  for (const mismatch of [
    { executionInput: { ...receipt.executionInput, investigation: { question: "Other question?", taskInstructions: instructions } } },
    { composition: { ...receipt.composition, agentProfileVersionId: "other-version" } },
    { scope: { ...receipt.scope, resource: "other-resource" } },
    { effectiveBudgets: { ...receipt.effectiveBudgets, maxSteps: budgets.maxSteps + 1 } },
    { privateSkill: { ...privateSkill, version: 2 } }
  ]) equal(matchesTaskReview(request, { ...receipt, ...mismatch }, choice, task.workspaceId, task.organisationId), false);
});

test("a fresh review can shift the next instant but cannot replace the reviewed projection", () => {
  equal(sameTaskReview(receipt, { ...receipt, nextRunAt: "2026-01-16T06:15:00.000Z" }), true);
  equal(sameTaskReview(receipt, { ...receipt, effectiveBudgets: { ...budgets, maxSteps: 9 } }), false);
  equal(sameTaskReview(receipt, { ...receipt, privateSkill: null }), false);
});
