import { GitHubRepositoryDecision, GitHubRepositoryInvestigation, githubReadCatalogue,
  githubRepositoryInvestigationSchema } from "@agentcontext/contracts/github-reads";
import { LambdaMonitoringInputDto, LambdaMonitoringResultDto } from "@agentcontext/contracts/lambda-scout";
import { LambdaMetricsV2InputDto, LambdaMetricsV2OutputDto } from "@agentcontext/contracts/lambda-tools";
import { isScoutInvestigation, lambdaScoutTool, lambdaSignal, knowledgeMessages, investigationMessages } from "@agentcontext/domain";
import { JiraTaskRequestDto, JiraTaskAckDto, JiraToolResultDto } from "@agentcontext/contracts/jira-write";
import { isJiraCreate, jiraTaskAckSchema } from "@agentcontext/domain";
import { KnowledgeDecisionDto, KnowledgeQuestionDto } from "@agentcontext/contracts/knowledge-assistant";
import { knowledgeContext, validateKnowledgeCalls } from "./knowledge-plan";
import { buildKnowledgeAnswer } from "./knowledge-answer";
import { InvestigationDecisionDto, ProtectedInvestigationInputDto } from "@agentcontext/contracts/investigation";
import { investigationContext, validateInvestigationCalls } from "./investigation-plan";
import { buildInvestigationReport } from "./investigation-report";
import { Annotation, Command, END, GraphRecursionError, START, StateGraph } from "@langchain/langgraph";
import { guardrailLimits, safeContent, showcaseGraphs } from "@agentcontext/domain";
import type { CompositionCapability, VersionedReference } from "@agentcontext/domain";
import { canReserveModelCall, GraphExecutionError } from "@agentcontext/domain/execution";
import { NativeGraphEnvelopeDto, RuntimeGraphStateDto, type RuntimeGraphState } from "@agentcontext/contracts/graph-runtime";
import { ArchetypeDefinitionDto, SkillDefinitionDto, ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";
import type { CompositionDefinitions, ModelGateway, RuntimeApprovals } from "@agentcontext/ports";
import type { ExecutionHandler, ToolGateway } from "@agentcontext/ports/execution";
import { ExecutionCheckpointSaver, type GraphBarrier, type GraphRun } from "./checkpoint-saver";
import { requireSafeModelOutcome, runModelNode } from "./model-node";
import { executeLedgerTool, runToolNode, toolContext } from "./tool-node";

const State = Annotation.Root({ data: Annotation<RuntimeGraphState>() });
const repositoryInvestigation = (snapshot: GraphRun["execution"]["compositionSnapshot"]) => snapshot.graph.id === "graph-investigator" &&
  snapshot.graph.version === 1 && snapshot.modelConfiguration.outputSchema?.id === githubRepositoryInvestigationSchema.id &&
  snapshot.modelConfiguration.outputSchema.version === githubRepositoryInvestigationSchema.version;
const same = (left: VersionedReference, right: VersionedReference) => left.id === right.id && left.version === right.version;
interface Dependencies {
  readonly catalog: CompositionDefinitions;
  readonly model: ModelGateway;
  readonly modelCallCeiling?: { maxTotalTokens: number; maxCostUsdMicros: number };
  readonly tools: ToolGateway;
  /** Trusted per-invocation defence in addition to the persisted execution step allowance. */
  readonly recursionCeiling?: number;
  readonly approvals?: RuntimeApprovals | undefined;
  readonly barrier?: GraphBarrier;
}

async function resolveContext(run: GraphRun, deps: Dependencies) {
  const snapshot = run.execution.compositionSnapshot;
  const graph = registry.find((entry) => same(entry, snapshot.graph) && entry.archetype === snapshot.archetype.id);
  if (!graph) throw new GraphExecutionError("UNSUPPORTED_GRAPH");
  if (graph.kind === "jira") {
    const [binding] = snapshot.tools;
    const output = snapshot.modelConfiguration.outputSchema;
    if (!deps.approvals || !binding?.connectorId || snapshot.tools.length !== 1 || !isJiraCreate(binding.tool) ||
        !output || !same(output, jiraTaskAckSchema)) throw new GraphExecutionError("UNSUPPORTED_GRAPH");
  }
  const archetype = ArchetypeDefinitionDto.safeParse(await deps.catalog.findArchetype(snapshot.archetype));
  if (!archetype.success || !same(archetype.data, snapshot.archetype) || !same(archetype.data.graph, graph) ||
      graph.required.some((cap) => !archetype.data.supportedCapabilities.includes(cap))) throw new GraphExecutionError("UNSUPPORTED_GRAPH");
  const messages: RuntimeGraphState["messages"] = [];
  const instructionAccess = await run.graphAccess();
  for (const ref of snapshot.skills) {
    const skill = SkillDefinitionDto.safeParse(await deps.catalog.findSkill(ref));
    if (!skill.success || !same(skill.data, ref)) throw new GraphExecutionError("INVALID_GRAPH_STATE");
    const scope = skill.data.scope;
    if (scope.organisationId !== run.execution.organisationId || (scope.type !== "organisation" &&
        scope.workspaceId !== run.execution.workspaceId) || (scope.type === "user" && scope.ownerId !== run.execution.principalId)) {
      throw new GraphExecutionError("AUTHORIZATION_REVOKED");
    }
    instructionAccess.check();
    messages.push({ role: "system", text: skill.data.instructions });
  }
  if (graph.kind === "jira") {
    const input = JiraTaskRequestDto.parse(instructionAccess.protectedInput());
    messages.push({role:"user",text:input.question});
  } else if (graph.kind === "knowledge") {
    const input = KnowledgeQuestionDto.parse((await run.graphAccess()).protectedInput());
    messages.push(...knowledgeMessages(input,run.execution.effectiveLimits));
  } else if (graph.kind === "investigation") {
    const input = ProtectedInvestigationInputDto.parse((await run.graphAccess()).protectedInput());
    messages.push(...investigationMessages(input,run.execution.createdAt,run.execution.effectiveLimits,isScoutInvestigation(run.execution)));
  } else if (repositoryInvestigation(snapshot)) {
    messages.push({ role: "user", text: KnowledgeQuestionDto.parse(instructionAccess.protectedInput()).question });
  } else if (graph.kind !== "monitoring") messages.push({ role: "user", text: "Review the synthetic checkout fixture." });
  if (!safeContent(messages, guardrailLimits.contextBytes)) throw new GraphExecutionError("INVALID_GRAPH_STATE");
  const tools: VersionedReference[] = [];
  for (const { tool } of snapshot.tools) {
    const found = ToolDefinitionDto.safeParse(await deps.catalog.findTool(tool));
    if (!found.success || !same(found.data, tool)) throw new GraphExecutionError("INVALID_GRAPH_STATE");
    if ((found.data.sideEffect === "read-only" || (graph.kind === "jira" && !!deps.approvals && isJiraCreate(tool))) && deps.tools.supports(found.data) && await deps.tools.eligible(await toolContext(run), tool)) {
      tools.push(tool);
    }
  }
  (await run.graphAccess()).check();
  return { graph, messages, tools };
}

function rootCheckpointId(map: unknown): unknown {
  return map && typeof map === "object" && "" in map ? map[""] : undefined;
}

function compile(run: GraphRun, deps: Dependencies, tools: readonly VersionedReference[], saver: ExecutionCheckpointSaver, kind: ProtectedKind, validateHistory: (state: RuntimeGraphState) => void, trustedSystemMessages: readonly string[]) {
  const enter = async (state: typeof State.State, parent: unknown) => {
    await saver.committed(rootCheckpointId(parent));
    const parsed = RuntimeGraphStateDto.safeParse(state.data);
    if (!parsed.success || parsed.data.executionId !== run.execution.id || !same(parsed.data.graph, run.execution.compositionSnapshot.graph)) {
      throw new GraphExecutionError("INVALID_GRAPH_STATE");
    }
    validateHistory(parsed.data);
    if (parsed.data.steps >= run.execution.effectiveLimits.maxSteps) throw new GraphExecutionError("GRAPH_STEP_LIMIT");
    (await run.graphAccess()).check();
    return { ...parsed.data, steps: parsed.data.steps + 1 };
  };
  if (kind === "monitoring") {
    return new StateGraph(State).addNode("observe", async (state, config) => {
      const parent = rootCheckpointId(config.configurable?.checkpoint_map);
      const current = await enter(state, config.configurable?.checkpoint_map);
      const context = await toolContext(run);
      const input = LambdaMonitoringInputDto.parse(context.access.protectedInput());
      const origin = run.execution.trigger;
      if (typeof parent !== "string" || origin?.triggerId !== input.triggerId || origin.version !== input.triggerVersion ||
          origin.occurrenceId !== input.occurrenceId || tools.length !== 1 || !same(tools[0]!, lambdaScoutTool)) {
        throw new GraphExecutionError("INVALID_GRAPH_STATE");
      }
      const { metric, statistic } = lambdaSignal(input.signal);
      const args = LambdaMetricsV2InputDto.parse({ resourceId: input.target.resourceId, region: input.target.region,
        metric, statistic, periodSeconds: input.periodSeconds, window: input.window });
      const resource = await deps.tools.selectResource(context, lambdaScoutTool, args);
      if (!resource || resource.id !== args.resourceId || resource.region !== args.region) throw new GraphExecutionError("AUTHORIZATION_REVOKED");
      const observed = await executeLedgerTool(run, deps.tools, { checkpointId: parent,
        occurrence: { namespace: "", nodeId: "observe", occurrence: "metric", ordinal: 0 }, arguments: args, tool: lambdaScoutTool, resource }, deps.barrier);
      LambdaMetricsV2OutputDto.parse(observed.value);
      return { data: { ...current, finished: true, edge: { parentId: parent, links: [observed.link] } } };
    }).addEdge(START, "observe").addEdge("observe", END).compile({ checkpointer: saver });
  }
  return new StateGraph(State)
    .addNode("initialise", async (state, config) => ({ data: await enter(state, config.configurable?.checkpoint_map) }))
    .addNode("model", async (state, config) => {
      const current = await enter(state, config.configurable?.checkpoint_map);
      let available = tools;
      if (kind === "investigation" && current.turn > 0) {
        const { targets, resolved } = investigationContext(current.messages);
        const context = await toolContext(run);
        const scope = resolved ? targets.map(r => ({ id: r.resourceId, region: r.region })) : [];
        const checked = await Promise.all(tools.map(t => deps.tools.eligible(context,t,scope)));
        available = tools.filter((_,i) => checked[i]);
      }
      const data = await runModelNode(run, deps.model, current, available, trustedSystemMessages, deps.barrier, deps.modelCallCeiling);
      if (data.outcome.kind === "tool-calls") {
        if (current.steps >= run.execution.effectiveLimits.maxSteps) throw new GraphExecutionError("GRAPH_STEP_LIMIT");
        const logical = await run.toolLedger.invocationBudget();
        if (!logical || data.outcome.calls.length > logical.logicalLimit - logical.logicalInvocations) {
          throw new GraphExecutionError("TOOL_BUDGET_EXHAUSTED");
        }
        const authority = await toolContext(run);
        const investigation = kind === "investigation" ? investigationContext(current.messages) : undefined;
        if (investigation) validateInvestigationCalls(investigation, data.outcome.calls, available, data.turn, current.steps);
        else if (kind === "jira") {
          if (data.turn !== 1 || data.outcome.calls.length !== 1 || !isJiraCreate(data.outcome.calls[0]!.tool) ||
              !available.some(isJiraCreate)) throw new GraphExecutionError("INVALID_GRAPH_STATE");
        } else if (kind === "knowledge") validateKnowledgeCalls(knowledgeContext(current.messages),data.outcome.calls,available,current.steps);
        for (const call of data.outcome.calls) {
          const member = investigation?.targets.find(r => r.resourceId === call.arguments.resourceId && r.region === call.arguments.region);
          const scope = member ? [{ id: member.resourceId, region: member.region }] : [];
          if (!await deps.tools.eligible(authority, call.tool, scope)) throw new GraphExecutionError("AUTHORIZATION_REVOKED");
        }
        const access = await run.graphAccess();
        access.timeAllowance();
        if (!canReserveModelCall(access.budget(), { maxTotalTokens: 1, maxCostUsdMicros: 1 })) {
          throw new GraphExecutionError("MODEL_BUDGET_EXHAUSTED");
        }
      }
      return { data };
    })
    .addNode("tools", async (state, config) => {
      const parent = config.configurable?.checkpoint_map;
      const current = await enter(state, parent);
      return { data: await runToolNode(run, deps.tools, current, rootCheckpointId(parent), deps.barrier, deps.approvals) };
    })
    .addNode("finalise", async (state, config) => {
      const current = await enter(state, config.configurable?.checkpoint_map);
      return { data: { ...current, edge: null, finished: true } };
    })
    .addEdge(START, "initialise").addEdge("initialise", "model")
    .addConditionalEdges("model", ({ data }) => data.outcome?.kind === "tool-calls" ? "tools" : "finalise")
    .addEdge("tools", "model").addEdge("finalise", END).compile({ checkpointer: saver });
}

type ProtectedKind = "monitoring" | "investigation" | "knowledge" | "jira" | undefined;
const registration = (archetype: string, required: CompositionCapability[], version = 1, kind?: ProtectedKind) => ({
  id: "graph-" + archetype, version, kind, archetype, format: 1 as const, required, compile
});
const registry = [registration("scout", ["monitoring", "structured-output"], 2, "monitoring"), registration("workflow",["external-write"],1,"jira"),registration("knowledge", ["knowledge"]), registration("investigator", ["external-read", "structured-output"]),
  registration(showcaseGraphs.investigation.archetype, ["external-read","structured-output","knowledge"],showcaseGraphs.investigation.version,"investigation"), registration(showcaseGraphs.knowledge.archetype,["knowledge","structured-output"],showcaseGraphs.knowledge.version,"knowledge")];

export class LangGraphExecutionHandler implements ExecutionHandler {
  constructor(private readonly deps: Dependencies) {
    const ceiling = deps.recursionCeiling ?? 256;
    if (!Number.isSafeInteger(ceiling) || ceiling < 1 || ceiling > 256) throw new Error("Invalid graph recursion ceiling");
  }
  async execute(run: GraphRun): ReturnType<ExecutionHandler["execute"]> {
    try {
      // Successful claims are charged atomically, even when no node write survives an interruption.
      const replacements = run.execution.workerAttempts - 1;
      if (replacements > run.execution.effectiveLimits.maxRetries &&
          replacements - (await run.graphAccess()).plannedResumes() > run.execution.effectiveLimits.maxRetries) {
        throw new GraphExecutionError("GRAPH_RECOVERY_LIMIT");
      }
      const { graph, messages, tools } = await resolveContext(run, this.deps);
      const saver = new ExecutionCheckpointSaver(run, this.deps.barrier, true);
      const trustedText = messages.flatMap(m => m.role === "system" ? [m.text] : []);
      function validateHistory(state: RuntimeGraphState) {
        if (messages.some((m, i) => JSON.stringify(m) !== JSON.stringify(state.messages[i]))) throw new GraphExecutionError("INVALID_GRAPH_STATE");
        if (state.outcome) requireSafeModelOutcome(state.outcome, trustedText);
        for (const m of state.messages.slice(messages.length)) {
          if (m.role === "system" || m.role === "user") throw new GraphExecutionError("INVALID_GRAPH_STATE");
          if (m.role === "assistant") requireSafeModelOutcome(m, trustedText);
        }
      }
      const compiled = graph.compile(run, this.deps, tools, saver, graph.kind, validateHistory, trustedText);
      const initial: RuntimeGraphState = { format: graph.format, executionId: run.execution.id, graph: run.execution.compositionSnapshot.graph,
        messages, turn: 0, steps: 0, finished: false, edge: null, outcome: null };
      const access = await run.graphAccess();
      const suspension = access.suspension();
      let command: Command<string, Record<string, never>, never> | undefined;
      if (suspension) {
        const checkpoint = await (run.persistence ?? access).checkpoint();
        if (!this.deps.approvals || checkpoint?.id !== suspension.checkpointId) throw new GraphExecutionError("INCOMPATIBLE_CHECKPOINT");
        const state = RuntimeGraphStateDto.parse(NativeGraphEnvelopeDto.parse(checkpoint.state).checkpoint.channel_values.data);
        validateHistory(state);
        const proposal = state.outcome;
        const ledger = proposal?.kind === "tool-calls" && await Promise.all(proposal.calls.map((_, ordinal) =>
          run.toolLedger.recordedIntent({ namespace: "", nodeId: "tools", occurrence: "turn-" + state.turn, ordinal })));
        const index = ledger ? ledger.findIndex(i => i?.invocationId === suspension.invocationId) : -1;
        if (proposal?.kind !== "tool-calls" || index < 0) throw new GraphExecutionError("INCOMPATIBLE_CHECKPOINT");
        const approval = await this.deps.approvals.assess(access, suspension.invocationId, proposal.calls[index]!.arguments);
        if (approval?.id !== suspension.approvalId) throw new GraphExecutionError("APPROVAL_INVALIDATED");
        if (approval.status === "pending") return { status: "waiting-human", suspension };
        command = new Command({ resume: approval.id });
        await this.deps.barrier?.("after-resume-claim");
      }
      const final = await compiled.invoke(command ?? (run.checkpoint ? null : { data: initial }), {
        configurable: { thread_id: run.execution.id, checkpoint_ns: "" }, durability: "sync",
        signal: run.signal, recursionLimit: Math.min(this.deps.recursionCeiling ?? 256, run.execution.effectiveLimits.maxSteps + 2)
      });
      if ("__interrupt__" in final) {
        const suspended = (await run.graphAccess()).suspension();
        if (!suspended || !this.deps.approvals) throw new GraphExecutionError("INCOMPATIBLE_CHECKPOINT");
        await this.deps.barrier?.("before-waiting-human");
        return { status: "waiting-human", suspension: suspended };
      }
      if (!graph.kind) await this.deps.barrier?.("before-terminal");
      (await run.graphAccess()).check();
      const state = RuntimeGraphStateDto.safeParse(final.data);
      if (!state.success || !state.data.finished || state.data.executionId !== run.execution.id ||
          !same(state.data.graph, run.execution.compositionSnapshot.graph)) throw new GraphExecutionError("INVALID_GRAPH_STATE");
      validateHistory(state.data);
      const outcome = state.data.outcome;
      if (graph.kind === "monitoring") {
        const access = await run.graphAccess(), link = state.data.edge?.links[0];
        if (!link || !(await (run.persistence ?? access).checkpoints()).some(cp => cp.invocationResults?.some(r => r.invocationId === link.invocationId &&
            r.attemptId === link.attemptId))) throw new GraphExecutionError("INVALID_GRAPH_STATE");
        await this.deps.barrier?.("before-artifact");
        await (await run.graphAccess()).stageResult(LambdaMonitoringResultDto.parse({ kind: "lambda-monitoring", executionId: run.execution.id,
          input: access.protectedInput(), evidence: { ...link, resultRef: "tool:" + link.attemptId } }));
        await this.deps.barrier?.("before-terminal");
        return { status: "succeeded", summary: "Protected Lambda measurement available." };
      }
      if (graph.kind === "jira") {
        const results = state.data.messages.filter(m=>m.role === "tool");
        if (outcome?.kind !== "structured" || !JiraTaskAckDto.safeParse(outcome.value).success || results.length !== 1 ||
            results[0]?.role !== "tool") throw new GraphExecutionError("INVALID_GRAPH_STATE");
        const result = JiraToolResultDto.parse(results[0].value);
        await this.deps.barrier?.("before-artifact");
        await (await run.graphAccess()).stageResult({kind:"jira-task",executionId:run.execution.id,...result});
        await this.deps.barrier?.("before-terminal");
        (await run.graphAccess()).check();
        return {status:"succeeded",summary:"Protected synthetic task result available."};
      }
      if (graph.kind && (outcome?.kind === "structured" || outcome?.kind === "text")) {
        const decision = graph.kind === "knowledge" ? KnowledgeDecisionDto : InvestigationDecisionDto;
        if (outcome.kind !== "structured" || !decision.safeParse(outcome.value).success) throw new GraphExecutionError("INVALID_GRAPH_STATE");
        const report = graph.kind === "knowledge" ? await buildKnowledgeAnswer(run,this.deps.tools,state.data) : await buildInvestigationReport(run,this.deps.tools,state.data);
        await this.deps.barrier?.("before-artifact");
        await (await run.graphAccess()).stageResult(JSON.parse(JSON.stringify(report)));
        await this.deps.barrier?.("before-terminal");
        (await run.graphAccess()).check();
        return { status: "succeeded", summary: graph.kind === "knowledge" ? "Protected knowledge answer available." : "Protected investigation report available." };
      }
      if (repositoryInvestigation(run.execution.compositionSnapshot)) {
        if (outcome?.kind !== "structured") throw new GraphExecutionError("INVALID_GRAPH_STATE");
        const { summary } = GitHubRepositoryDecision.parse(outcome.value);
        const file = state.data.messages.find(message => message.role === "tool" && message.toolCallId === "repository-3");
        const evidence = githubReadCatalogue["github.repository.file.read"].result.parse(file?.role === "tool" ? file.value : null);
        const { repositoryId, fullName, commitSha, path, observedAt } = evidence;
        await (await run.graphAccess()).stageResult(GitHubRepositoryInvestigation.parse({ kind: "github-repository-investigation",
          synthetic: true, executionId: run.execution.id, summary, repositoryId, fullName, commitSha, path, observedAt }));
        (await run.graphAccess()).check();
        return { status: "succeeded", summary: "Protected synthetic repository investigation available." };
      }
      if ((outcome?.kind === "text" || outcome?.kind === "structured") && state.data.messages.some(message => message.role === "tool")) {
        return { status: "succeeded", summary: "Execution completed with protected tool evidence." };
      }
      if ((outcome?.kind === "text" || outcome?.kind === "structured") && run.execution.compositionSnapshot.skills.length) {
        return { status: "succeeded", summary: "Execution completed using protected skill instructions." };
      }
      if (outcome?.kind === "text") return { status: "succeeded", summary: outcome.text };
      if (outcome?.kind === "structured") return { status: "succeeded", summary: JSON.stringify(outcome.value) };
      throw new GraphExecutionError(outcome?.kind === "refusal" ? "MODEL_REFUSAL" : outcome?.kind === "incomplete" ? "MODEL_INCOMPLETE" :
        outcome?.kind === "failure" && outcome.code === "budget_exhausted" ? "MODEL_BUDGET_EXHAUSTED" : "MODEL_FAILURE");
    } catch (error) {
      if (error instanceof GraphExecutionError) return { status: "failed", code: error.code };
      if (error instanceof GraphRecursionError) return { status: "failed", code: "GRAPH_STEP_LIMIT" };
      return { status: "failed", code: "INVALID_GRAPH_STATE" };
    }
  }
}
