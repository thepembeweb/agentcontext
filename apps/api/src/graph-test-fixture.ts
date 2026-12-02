import { LangGraphExecutionHandler } from "@agentcontext/agent-framework";
import { SyntheticMetricsAdapter } from "@agentcontext/adapters-mock/execution";
import { createDemoRuntime, demoOrganisation, type DemoRuntimeState } from "@agentcontext/demo-runtime";
import { vi } from "vitest";
import type { SyntheticConnectorScope } from "@agentcontext/adapters-mock/execution";
import { awsAccessProfile } from "@agentcontext/domain";
import { createScriptedModelGateway, demoModelScenario } from "@agentcontext/demo-runtime/model-gateway";
import type { ModelRequest, ProviderModelOutcome, RequestedExecutionLimits } from "@agentcontext/domain";
import type { ExecutionHandler } from "@agentcontext/ports/execution";
import type { LambdaDataProvider, ModelGateway, ModelScheduler } from "@agentcontext/ports";
import { simulatedGraphHandler } from "./simulated-graph";

type Run = Parameters<ExecutionHandler["execute"]>[0];
type Scenario = Parameters<typeof demoModelScenario>[0];
export const workspace = "workspace-platform";
export const owner = { organisationId: demoOrganisation.id, principalId: "user-daniel", requestId: "graph-test" };
/** Lower-layer withdrawal fixture for legacy dispatch tests, including changes after admission.
 * Public mode changes with active bindings are independently rejected by the migration tests. */
export async function setFixtureMode(s: DemoRuntimeState, mode: "managed" | "independent") {
  const ws = (await s.identity.workspaces.findById(workspace))!;
  const audit = s.audit.createEvent({ ...owner, actorId: owner.principalId, workspaceId: ws.id, resourceId: ws.id, resourceType: "workspace",
    action: "workspace:update", outcome: "success", metadata: { previousConnectorAccessMode: ws.connectorAccessMode, connectorAccessMode: mode } });
  if (!await s.identity.commitModeMigration({ ...ws, connectorAccessMode: mode },audit,() => true,() => {})) throw new Error("Fixture mode unchanged");
}
export const investigator = "agent-lambda-investigator";
export const knowledge = "agent-knowledge-assistant";

export function latch() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { open, wait };
}

export async function fixture(options: {
  templates?: import("@agentcontext/domain").TemplateRegistry;
  beforeTraceAppend?: import("@agentcontext/demo-runtime").DemoRuntimeOptions["beforeTraceAppend"];
  approvals?: boolean;
  jira?: boolean;
  jiraFaults?: import("@agentcontext/adapters-mock/execution").JiraFaults;
  question?: string;
  investigation?: import("@agentcontext/contracts/investigation").InvestigationInput;
  profile?: string; first?: Scenario; restricted?: boolean; principal?: string; toolGrant?: boolean; grantDuration?: number; normalEntry?: boolean; recursionCeiling?: number; limits?: Partial<RequestedExecutionLimits>;
  barrier?: (stage: string) => Promise<void>;
  scheduler?: ModelScheduler;
  independent?: boolean;
  sessionRemainingMs?: number;
  delegatePersonalSession?: boolean;
  configure?: (state: DemoRuntimeState, advance: (ms: number) => void) => Promise<void>;
  modelUsage?: import("@agentcontext/domain").ModelUsage;
  modelGateway?: (catalog: import("@agentcontext/ports").CompositionDefinitions, clock: import("@agentcontext/ports").Clock, scheduler: ModelScheduler) => ModelGateway;
  modelCallCeiling?: { maxTotalTokens: number; maxCostUsdMicros: number };
  modelExposure?: import("@agentcontext/domain").ModelExposure;
  script?: (request: ModelRequest) => ProviderModelOutcome;
  lambdaData?: LambdaDataProvider;

} = {}) {
  let elapsed = 0;
  const clock = { now: () => new Date(Date.UTC(2026, 0, 1) + elapsed) };
  const scheduler = options.scheduler ?? { schedule: () => () => {} };
  const hasher = { hash: async (s: string) => s, verify: async (s: string, hash: string) => s === hash };

  const requests: ModelRequest[] = [];
  const runs: Run[] = [];
  let modelCatalog: import("@agentcontext/ports").CompositionDefinitions | undefined;
  const model: ModelGateway = { invoke: (request, controls) => {
    requests.push(request);
    if (options.modelGateway && modelCatalog) return options.modelGateway(modelCatalog, clock, scheduler).invoke(request, controls);
    const scenario = request.modelCallId === "turn-1" ? options.first ?? "multiple-tools" : "structured";
    const { assignment } = demoModelScenario(scenario, request.executionId, request.modelCallId);
    const scripted = options.script && { ...assignment, exposure: options.modelExposure ?? assignment.exposure, steps: [{ result: {
      outcome: options.script(request), usage: options.modelUsage ?? { inputTokens: 6, outputTokens: 4, totalTokens: 10, costUsdMicros: 9, provenance: "scripted" as const }
    } }] };
    return createScriptedModelGateway({ clock, scheduler, ...((options.investigation || options.question || options.jira) && modelCatalog && { catalog: modelCatalog }), assignments: [scripted || assignment] }).invoke(request, controls);
  } };
  const adapter = new SyntheticMetricsAdapter();
  const runtime = await createDemoRuntime({
    ...(options.templates && { templates: options.templates }),
    syntheticMetricsAdapter: adapter,
    ...(options.beforeTraceAppend && { beforeTraceAppend: options.beforeTraceAppend }),
    ...(options.jiraFaults && {jiraFaults:options.jiraFaults}),
    ...(options.lambdaData && { syntheticLambdaData: options.lambdaData }),
    clock, hasher, tokens: { ...hasher, issue: async () => { throw new Error("Unused"); } },
    executionScheduler: scheduler, executionLeaseDurationMs: 100,
    executionCeilings: { maxSteps: 12, maxToolInvocations: 8, maxDurationMs: 1000, maxRetries: 1,
      maxTotalTokens: 4000, maxCostUsdMicros: 10000, ...options.limits },
    executionHandlerFactory: (catalog, tools, approvalService) => {
      modelCatalog = catalog;
      const approvals = options.approvals ? approvalService : undefined;
      const handler = options.normalEntry ? simulatedGraphHandler(clock, catalog, tools, scheduler, approvals,options.barrier) :
        new LangGraphExecutionHandler({ model, tools, catalog, approvals, ...(options.modelCallCeiling && { modelCallCeiling: options.modelCallCeiling }), ...(options.recursionCeiling && { recursionCeiling: options.recursionCeiling }), ...(options.barrier && { barrier: options.barrier }) });
      return { execute: (run) => { runs.push(run); return handler.execute(run); } };
    }
  });
  if (options.jira) await runtime.load("jira-follow-up");
  if (options.question) await runtime.load("knowledge-assistant");
  if (options.investigation) await runtime.load("lambda-investigation");
  const state = runtime.state;
  const actor = { ...owner, principalId: options.principal ?? (options.restricted ? "user-jordan" : owner.principalId) };
  const agentProfileId = options.profile ?? (options.jira ? "agent-checkout-follow-up" : options.question ? knowledge : investigator);
  if (agentProfileId === knowledge && !options.question) {
    await state.identity.seedAgent({ id: knowledge, workspaceId: workspace, name: "Synthetic knowledge fixture", archetype: "knowledge", status: "active" });
  }
  if (options.independent) {
    await setFixtureMode(state,"independent");
    const pending = await state.awsConnectors.create(owner, workspace, { name: "Independent checkout", partition: "aws",
      accountId: "000000000000", accessProfile: awsAccessProfile, enabledRegions: ["eu-west-1"], authentication: options.sessionRemainingMs === undefined ? "workspace-role" : "temporary-session" });
    const connectorId = pending.id;
    await state.awsConnectors.operate(owner, workspace, connectorId, { operation: "verify", expectedRevision: pending.accessRevision });
    const prior = await state.compositionRepository.findProfileVersion(agentProfileId, agentProfileId + "-v1");
    if (!prior) throw new Error("Missing fixture profile");

    const updated = await state.compositionRepository.appendVersion({ ...prior, id: agentProfileId + "-v2", version: 2,
      tools: prior.tools.map(b => b.connectorId ? { ...b, connectorId } : b),
      connectorBindings: prior.connectorBindings.map(b => ({ ...b, mode: "independent", connectorId })) }, prior.id);
    if (updated !== "updated") throw new Error("Failed to pin Independent fixture");
    if (options.delegatePersonalSession) {
      const { data } = await state.connectorGovernance.inspect(owner, workspace, connectorId, () => true);
      let revision = data.revision;
      for (const target of data.targets.filter(t => prior.connectorBindings.some(b =>
        b.resourceIds.includes(t.providerResourceId) && b.requiredCapabilities.includes(t.capability)))) {
        const saved = await state.connectorGovernance.create(owner, workspace, connectorId, { expectedRevision: revision,
          principalId: actor.principalId, authorisation: { kind: "delegation", purposes: ["interactive"] },
          target, expiresAt: data.expiresAt! }, () => true);
        revision = saved.data.revision;
      }
    }
    if (options.sessionRemainingMs !== undefined) elapsed += 3_600_000 - options.sessionRemainingMs;
  }
  const grant = options.restricted && await state.resourceGrants.add(owner, workspace, {
    resourceId: agentProfileId, resourceType: "agent", subjectType: "user", subjectId: actor.principalId,
    effect: "allow", actions: ["agent:execute"], expiresAt: null
  });
  if (options.restricted && options.toolGrant !== false) await state.resourceGrants.add(owner, workspace, {
    resourceId: "lambda-metrics", resourceType: "tool", subjectType: "user", subjectId: actor.principalId,
    effect: "allow", actions: ["tool:execute"], expiresAt: options.grantDuration ? new Date(clock.now().getTime() + options.grantDuration).toISOString() : null
  });
  await options.configure?.(state, ms => { elapsed += ms; });
  const record = await state.executionService.create(actor, workspace, { agentProfileId, ...(options.jira && {jiraTask:{question:"Create a follow-up task for the checkout investigation."}}), ...(options.question && {knowledgeQuestion:{question:options.question}}), ...(options.investigation && { investigation: options.investigation }) });
  const scope = { executionId: record.id, workspaceId: workspace, organisationId: owner.organisationId,
    simulationGeneration: record.simulationGeneration };
  // Malformed projections are injected only by fault tests, outside the normal management and runtime APIs.
  const project = state.awsRepository.scope.bind(state.awsRepository), revision = state.awsRepository.revision.bind(state.awsRepository);
  const faults = new Map<string, SyntheticConnectorScope>();
  let changes = 0;
  function replaceScope(scope: SyntheticConnectorScope) {
    faults.set(scope.connector.id, structuredClone(scope));
    changes++;
    vi.spyOn(state.awsRepository, "scope").mockImplementation(id => faults.get(id) ?? project(id));
    vi.spyOn(state.awsRepository, "revision").mockImplementation(() => revision() + changes);
  }
  return { runtime, state, record, actor, adapter, tools: state.toolGateway, requests, runs, scope, replaceScope,
    process: () => state.executionWorker.processNext(),
    inspect: () => state.executionRepository.findById(record.id),
    history: () => state.executionRepository.listCheckpoints(scope, ""),
    expire: () => { elapsed += 101; },
    advance: (ms: number) => { elapsed += ms; },
    revoke: async () => { if (grant) await state.resourceGrants.remove(owner, workspace, grant.id); },
    replace: async () => {
      await state.executionQueue.enqueue({ executionId: record.id, simulationGeneration: record.simulationGeneration });
      return state.createExecutionWorker("replacement").processNext();
    }
  };
}
