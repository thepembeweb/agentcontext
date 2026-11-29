import { canonicalJson, sha256, type AgentEvidence, type EvaluationWindow, type ModelJson, type TaskProjection } from "@agentcontext/domain";
import { traceLimits, type ExecutionBudgetDimension, type TraceEvent } from "@agentcontext/domain/execution";
import { ExecutionConflictError, ExecutionNotFoundError, type ExecutionService } from "./execution-service";
import type { RequestActor } from "./workspaces";

export const canonicalEvaluationValue = (value: unknown) => canonicalJson(JSON.parse(JSON.stringify(value)) as ModelJson);
export const evaluationDigest = (value: unknown) => sha256(canonicalEvaluationValue(value));
export type ProjectTask = (value: unknown, record: import("@agentcontext/domain/execution").ExecutionRecord) => TaskProjection | null;

export async function readAgentEvidence(service: ExecutionService, project: ProjectTask, mode: EvaluationWindow["mode"],
  actor: RequestActor, ws: string, id: string, session: () => boolean, input: ModelJson) {
  const record = await service.owned(actor, ws, id);
  if (!record.terminalOutcome) throw new ExecutionConflictError("Evaluate a terminal execution");
  const snapshot = await service.captureTrajectory(actor, ws, id, session);
  let page = (await snapshot.read())();
  const header = page.header, operations = snapshot.operations();
  if (header.executionId !== id || header.organisationId !== actor.organisationId || header.workspaceId !== ws ||
      header.generation !== record.simulationGeneration || header.revision !== record.revision || header.status !== record.status ||
      !header.terminalStatus || header.head < header.floor || header.head - header.floor > traceLimits.events ||
      header.budget.revision !== record.budget.revision || !operations) throw new ExecutionConflictError();
  const events: TraceEvent[] = [];
  for (;;) {
    if (page.header.snapshotId !== header.snapshotId || page.events.some((v,i) => v.sequence !== header.floor + events.length + i + 1)) {
      throw new ExecutionConflictError("Discontinuous trajectory evidence");
    }
    events.push(...page.events);
    if (!page.next) break;
    if (!page.events.length || events.length >= header.head - header.floor) throw new ExecutionConflictError();
    page = (await snapshot.read(page.next))();
  }
  if (events.length !== header.head - header.floor) throw new ExecutionConflictError();
  const publication = record.status === "succeeded" ? await service.resultDisclosure(actor, ws, id, undefined, session) : null;
  const task = publication ? project(publication.data, record) : null;
  if (publication && !task) throw new ExecutionNotFoundError();

  const config = record.compositionSnapshot;
  const { budget, ledger } = header;
  const settled = (d: ExecutionBudgetDimension) => budget.usageOverflow || d.unknownUsage || d.overflow || d.reserved !== 0 ? null : d.consumed;
  const window: EvaluationWindow = {
    snapshotId: header.snapshotId, executionId: id, organisationId: header.organisationId, workspaceId: ws, generation: header.generation,
    profile: { id: record.agentProfileId, version: config.agentProfileVersion }, profileVersionId: config.agentProfileVersionId,
    skills: [...config.skills], limits: record.effectiveLimits, inputDigest: await evaluationDigest(input),
    graph: config.graph, model: config.modelConfiguration, configurationDigest: await evaluationDigest([config, record.effectiveLimits]),
    mode: task?.mode ?? mode, floor: header.floor, head: header.head, revision: header.revision, status: header.status, failureCode: header.failureCode, budget,
    observationLoss: header.observationLoss, completeness: header.completeness, ledgerComplete: ledger.complete,
    available: header.available, retainedCounts: header.retainedCounts, taskOutcome: task?.outcome ?? null,
    measures: { tokens: settled(budget.tokens), costUsdMicros: settled(budget.costUsdMicros),
      elapsedMs: record.startedAt && record.completedAt ? Date.parse(record.completedAt) - Date.parse(record.startedAt) : null,
      logicalInvocations: ledger.complete ? new Set(ledger.entries.map(r => r.invocationId)).size : null,
      admittedAttempts: ledger.complete ? ledger.entries.filter(r => r.attemptId).length : null,
      jiraEntries: operations.jiraEntries, jiraEffects: operations.jiraEffects }
  };
  const current = () => session() && snapshot.current() && (!publication || publication.current());
  if (!current()) throw new ExecutionNotFoundError();
  const evidence: AgentEvidence = { window, ledger, operations, events, task };
  return { evidence, current };
}
