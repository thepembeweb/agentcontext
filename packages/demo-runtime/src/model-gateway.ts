import { AuthoringReplyDto } from "@agentcontext/contracts";
import { authoringSchema } from "@agentcontext/domain";
import { JiraTaskAckDto, JiraCreateInputDto, JiraToolResultDto } from "@agentcontext/contracts/jira-write";
import { KnowledgeDecisionDto } from "@agentcontext/contracts/knowledge-assistant";
import { knowledgeRegistrations } from "./knowledge-tools";
import { InvestigationDecisionDto, PublishedSearchInputDto, PublishedSearchOutputDto } from "@agentcontext/contracts/investigation";
import { InMemoryCompositionRepository, ScriptedModelAdapter, type ScriptedModelAssignment } from "@agentcontext/adapters-mock";
import type { FaultName } from "@agentcontext/contracts";
import { DefaultModelGateway, ModelInterrupted } from "@agentcontext/application";
import { LambdaLibraryAcknowledgementDto } from "@agentcontext/contracts/lambda-tools";
import { ModelGatewayCodecs } from "@agentcontext/contracts/model-gateway";
import { KnowledgeResponseDto, LambdaFindingsDto, LambdaMetricsInputDto, SyntheticMetricsOutputDto } from "@agentcontext/contracts/model-gateway-fixtures";
import type { ModelMessage, ModelRequest, ModelUsage, ProviderModelOutcome } from "@agentcontext/domain";
import type { Clock, CompositionDefinitions, ModelGateway, ModelScheduler, ModelSchemaRegistry } from "@agentcontext/ports";
import { systemExecutionScheduler } from "./execution-runtime";
import { lambdaToolSchema } from "./lambda-tools";
import { GitHubRepositoryDecision, githubRepositoryInvestigationSchema } from "@agentcontext/contracts/github-reads";
import { githubFixtureTools } from "./github-repository-tools";
export { githubFixtureDecision,githubRepositoryDecision } from "./github-repository-tools";
import { compositionSeed } from "./agent-composition";

export const modelFixtureSchemas: ModelSchemaRegistry = {
  resolve(reference) {
    if (reference.id === authoringSchema.id && reference.version === authoringSchema.version) return AuthoringReplyDto;
    if (reference.version === 2 && reference.id === "schema-search-published-input") return PublishedSearchInputDto;
    if (reference.version === 2 && reference.id === "schema-search-published-output") return PublishedSearchOutputDto;
    for (const op of knowledgeRegistrations) {
      if (reference.version !== op.tool.version) continue;
      if (reference.id === op.inputSchema.id) return op.input;
      if (reference.id === op.outputSchema.id) return op.output;
    }
    if (reference.version === githubRepositoryInvestigationSchema.version) {
      if (reference.id === githubRepositoryInvestigationSchema.id) return GitHubRepositoryDecision;
      for (const tool of githubFixtureTools) {
        const schema = tool.schemas.find(item => item.reference.id === reference.id);
        if (schema) return schema.schema;
      }
    }
    const library = lambdaToolSchema(reference.id, reference.version);
    if (library || reference.version !== 1) return library;
    switch (reference.id) {
      case "schema-jira-create-issue-input": return JiraCreateInputDto;
      case "schema-jira-create-issue-output": return JiraToolResultDto;
      case "schema-jira-follow-up-ack": return JiraTaskAckDto;
      case "schema-knowledge-decision": return KnowledgeDecisionDto;
      case "schema-investigation-decision": return InvestigationDecisionDto;
      case "schema-lambda-library-ack": return LambdaLibraryAcknowledgementDto;
      case "schema-investigation-findings": return LambdaFindingsDto;
      case "schema-knowledge-response": return KnowledgeResponseDto;
      case "schema-lambda-metrics-input": return LambdaMetricsInputDto;
      case "schema-lambda-metrics-output": return SyntheticMetricsOutputDto;
      default: return null;
    }
  }
};

export function createDemoModelCatalog(): InMemoryCompositionRepository {
  return new InMemoryCompositionRepository(compositionSeed);
}

/** Standalone demo composition root. Every scripted call must be explicitly assigned. */
export function createScriptedModelGateway(options: {
  clock: Clock; scheduler?: ModelScheduler; catalog?: Pick<CompositionDefinitions, "findModelCapabilities" | "findTool">;
  consume?: ((id: FaultName) => boolean) | undefined;
  assignments: readonly ScriptedModelAssignment[];
  decide?: (request: import("@agentcontext/domain").ProviderModelRequest) => ProviderModelOutcome;
}): ModelGateway {
  const scheduler = options.scheduler ?? systemExecutionScheduler;
  const adapter = new ScriptedModelAdapter(options.assignments, scheduler, options.decide);
  const consume = options.consume;
  return new DefaultModelGateway({
    clock: options.clock, scheduler, catalog: options.catalog ?? createDemoModelCatalog(), schemas: modelFixtureSchemas,
    providers: new Map([["scripted", {
      estimate: request => adapter.estimate(request),
      invoke: async (request, control) => {
        control.signal.throwIfAborted();
        if (consume?.("model-timeout")) throw new ModelInterrupted("timeout");
        const usage = { inputTokens:1, outputTokens:0, totalTokens:1, costUsdMicros:0, provenance:"scripted" };
        if (consume?.("model-unavailable")) return { outcome:{kind:"failure",code:"provider_unavailable"}, usage };
        if (consume?.("model-refusal")) return { outcome:{kind:"refusal"}, usage };
        if (consume?.("model-invalid-output")) return { outcome:{kind:"structured",value:{}}, usage };
        const omitUsage = consume?.("model-missing-usage");
        const result = await adapter.invoke(request,control);
        return omitUsage ? {outcome:result.outcome} : result;
      }
    }]]),
    codecs: ModelGatewayCodecs
  });
}

const metrics = { id: "lambda-metrics", version: 1 };
const proposal = { id: "proposal-1", tool: metrics, arguments: { functionName: "checkout", minutes: 15 } };
const normal: ModelUsage = { inputTokens: 6, outputTokens: 4, totalTokens: 10, costUsdMicros: 9, provenance: "scripted" };
const failed: ModelUsage = { inputTokens: 5, outputTokens: 0, totalTokens: 5, costUsdMicros: 3, provenance: "scripted" };
const findings = { kind: "structured", value: { summary: "Synthetic checkout latency increased.", p95Ms: 620 } } as const;
const text = { kind: "text", text: "This response is scripted." } as const;
const step = (outcome: ProviderModelOutcome, usage = normal) => ({ result: { outcome, usage } });

interface Scenario {
  readonly profile?: "lambda" | "knowledge-structured";
  readonly withTools?: boolean;
  readonly limits?: ModelRequest["limits"];
  readonly steps: ScriptedModelAssignment["steps"];
}

const scenarios = {
  text: { steps: [step(text)] },
  structured: { profile: "lambda", steps: [step(findings)] },
  clarification: { profile: "knowledge-structured", steps: [step({ kind: "structured", value: { kind: "clarification", question: "Which incident window?" } })] },
  "single-tool": { profile: "lambda", withTools: true, steps: [step({ kind: "tool-calls", calls: [proposal], text: "Checking latency." })] },
  "multiple-tools": { profile: "lambda", withTools: true, steps: [step({ kind: "tool-calls", calls: [
    proposal, { ...proposal, id: "proposal-2", arguments: { functionName: "checkout", minutes: 30 } }
  ] })] },
  "tool-result": { profile: "lambda", steps: [step(findings)] },
  "invalid-structured": { profile: "lambda", steps: [step({ kind: "structured", value: { summary: "Incomplete" } })] },
  "unknown-tool": { profile: "lambda", withTools: true, steps: [step({ kind: "tool-calls", calls: [{ ...proposal, tool: { id: "unknown", version: 1 } }] })] },
  "rate-limit": { steps: [step({ kind: "failure", code: "rate_limited", retryAfterMs: 250 }, failed), step(text)] },
  transient: { steps: [step({ kind: "failure", code: "transient_provider_failure" }, failed), step(text)] },
  permanent: { steps: [step({ kind: "failure", code: "permanent_provider_failure" }, failed)] },
  timeout: { limits: { timeoutMs: 50 }, steps: [{ ...step(text), delayMs: 5_000 }] },
  cancellation: { steps: [{ ...step(text), delayMs: 5_000 }] },
  "token-exhaustion": { limits: { maxTotalTokens: 0 }, steps: [step(text)] },
  "cost-exhaustion": { limits: { maxCostUsdMicros: 0 }, steps: [step(text)] },
  truncated: { profile: "lambda", steps: [step({ kind: "incomplete", reason: "length" })] },
  refusal: { steps: [step({ kind: "refusal" })] }
} satisfies Record<string, Scenario>;

export function demoModelScenario(name: keyof typeof scenarios, executionId: string, modelCallId: string) {
  const scenario: Scenario = scenarios[name];
  const profileId = scenario.profile === "lambda" ? "agent-lambda-investigator" : "agent-knowledge-assistant";
  const profile = compositionSeed.profiles.find((item) => item.id === profileId);
  const version = compositionSeed.versions.find((item) => item.agentProfileId === profileId);
  if (!profile || !version) throw new Error("Missing scripted composition fixture");
  const { id, agentProfileId, version: ordinal, createdBy: _createdBy, createdAt: _createdAt, sourceTemplate: _template, ...configuration } = version;
  const assistantVariant = scenario.profile === "knowledge-structured";
  const modelConfiguration = assistantVariant ? {
    ...configuration.modelConfiguration, outputSchema: { id: "schema-knowledge-response", version: 1 }
  } : configuration.modelConfiguration;
  const messages: ModelMessage[] = [{ role: "user", text: "Investigate the synthetic checkout incident." }];
  if (name === "tool-result") messages.push(
    { role: "assistant", toolCalls: [{ ...proposal, modelCallId: "prior-model-call" }] },
    { role: "tool", toolCallId: proposal.id, value: { p95Ms: 620 } }
  );
  const request: ModelRequest = {
    modelCallId, executionId, messages, tools: scenario.withTools ? [metrics] : [], limits: scenario.limits,
    composition: {
      ...configuration, modelConfiguration, schemaVersion: 1, organisationId: profile.organisationId, workspaceId: profile.workspaceId,
      agentProfileId, agentProfileVersionId: assistantVariant ? `${id}-structured-fixture` : id,
      agentProfileVersion: assistantVariant ? ordinal + 1 : ordinal, graph: { id: `graph-${configuration.archetype.id}`, version: 1 }
    }
  };
  const assignment: ScriptedModelAssignment = {
    identity: { modelCallId, executionId, organisationId: profile.organisationId, workspaceId: profile.workspaceId },
    exposure: { maxInputTokens: 8, maxBaseCostUsdMicros: 5, maxOutputTokenCostUsdMicros: 2 },
    steps: scenario.steps
  };
  return { request, assignment };
}
