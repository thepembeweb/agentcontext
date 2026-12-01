import { knowledgeRegistrations } from "./knowledge-tools";
import { publishedInput, publishedOutput, publishedTool } from "./published-tool";
import type { CompositionSeed } from "@agentcontext/adapters-mock";
import type {
  AgentComposition, AgentProfile, AgentProfileVersion, ArchetypeDefinition, DefinitionVersion,
  SkillDefinition, ToolDefinition, VersionedReference
} from "@agentcontext/domain";
import type { CompositionConnectorResource } from "@agentcontext/ports";
import { syntheticCheckoutResource, type SyntheticConnectorScope } from "@agentcontext/adapters-mock/execution";
import { lambdaLibraryTools } from "./lambda-tools";
import { demoOrganisation, demoOrganisationId } from "./fixtures";

const workspaceId = "workspace-platform";
const createdBy = "user-daniel";
const createdAt = demoOrganisation.createdAt;
const connectorId = "connector-northstar-aws";
const checkoutLambda = syntheticCheckoutResource.id;

const ref = (id: string, version = 1): VersionedReference => ({ id, version });
const definition = (id: string, name: string, description: string): DefinitionVersion =>
  ({ ...ref(id), name, description, status: "active", createdBy, createdAt });

const archetypes: readonly ArchetypeDefinition[] = [
  { ...definition("investigator", "Investigator", "Collect and reconcile operational evidence."),
    category: "investigator", graph: ref("graph-investigator"), requiredCapabilities: ["external-read", "structured-output"],
    supportedCapabilities: ["external-read", "knowledge", "structured-output", "monitoring"] },
  { ...definition("knowledge", "Knowledge", "Answer questions using published evidence."),
    category: "knowledge", graph: ref("graph-knowledge"), requiredCapabilities: ["knowledge"],
    supportedCapabilities: ["knowledge", "clarification"] },
  { ...definition("interview", "Interview", "Clarify gaps through iterative questions."),
    category: "interview", graph: ref("graph-interview"), requiredCapabilities: ["clarification"],
    supportedCapabilities: ["clarification", "structured-output"] },
  { ...definition("scout", "Scout", "Summarise anomalies in bounded monitoring windows."),
    category: "scout", graph: ref("graph-scout"), requiredCapabilities: ["monitoring", "structured-output"],
    supportedCapabilities: ["external-read", "monitoring", "structured-output"] },
  { ...definition("workflow", "Workflow", "Apply a bounded sequence of steps."),
    category: "workflow", graph: ref("graph-workflow"), requiredCapabilities: [],
    supportedCapabilities: ["external-read", "external-write", "knowledge", "structured-output", "clarification"] }
];

const modelOutput = { findings: ref("schema-investigation-findings"), summary: ref("schema-monitoring-summary") };
function tool(
  id: string, name: string, description: string, capabilities: ToolDefinition["capabilities"],
  connectorRequirement?: ToolDefinition["connectorRequirement"]
): ToolDefinition {
  return {
    ...definition(id, name, description), inputSchema: ref(`schema-${id}-input`), outputSchema: ref(`schema-${id}-output`),
    capabilities, connectorRequirement, sideEffect: "read-only", timeoutMs: 10_000, maxAttempts: 2
  };
}

const awsTools = {
  list: tool("lambda-list", "List Lambda functions", "List functions in the selected scope.", ["external-read"],
    { providerId: "aws", capabilities: ["lambda:inventory"] }),
  configuration: tool("lambda-config", "Inspect Lambda configuration", "Read timeout and memory settings.", ["external-read"],
    { providerId: "aws", capabilities: ["lambda:configuration"] }),
  metrics: tool("lambda-metrics", "Read CloudWatch metrics", "Fetch latency and errors for a monitoring window.", ["external-read", "monitoring"],
    { providerId: "aws", capabilities: ["cloudwatch:metrics"] })
};
const knowledgeTools = [
  tool("search-published", "Search published knowledge", "Find published evidence in an authorised scope.", ["knowledge"]),
  tool("exact-citation", "Retrieve a citation", "Fetch the cited evidence by identifier.", ["knowledge"]),
  tool("clarify", "Request clarification", "Ask the user for missing context.", ["clarification"])
];
const latency: SkillDefinition = {
  ...definition("investigate-lambda-latency", "Investigate elevated Lambda latency", "Compare p95 latency with configuration changes."),
  scope: { type: "organisation", organisationId: demoOrganisationId },
  instructions: "Compare p95 latency before and during the incident. Inspect memory and timeout changes. Cite the runbook and mark gaps.",
  tools: Object.values(awsTools).map(({ id, version }) => ref(id, version)),
  inputSchema: ref("schema-investigation-window"), outputSchema: modelOutput.findings
};

const privateLatency = (ownerId: string, instructions: string): SkillDefinition => ({
  ...latency, id: `${latency.id}-${ownerId}`, createdBy: ownerId, instructions,
  scope: { type: "user", organisationId: demoOrganisationId, workspaceId, ownerId }
});
const daniel = privateLatency("user-daniel", "Start with the p95 latency split by invoked version.");
const alex = privateLatency("user-alex", "Start by comparing cold-start and steady-state latency.");

const awsToolBinding = ({ id, version }: VersionedReference) => ({ tool: ref(id, version), connectorId });
const awsCapabilities = ["lambda:inventory", "lambda:configuration", "cloudwatch:metrics"];
const awsResource: CompositionConnectorResource = {
  connectorId, providerResourceId: checkoutLambda, capabilities: awsCapabilities, regions: ["eu-west-1"]
};
const base = {
  modelConfiguration: { providerId: "scripted", modelId: "composition-demo", maxOutputTokens: 1_000 },
  policyReferences: [{ id: "policy-agent-defaults" }],
  executionLimits: { maxSteps: 12, maxToolInvocations: 8, maxDurationMs: 60_000, maxRetries: 1, maxTotalTokens: 4_000 }
};

export const lambdaInsightsComposition: AgentComposition = {
  ...base, archetype: ref("investigator"),
  skills: [ref(latency.id)],
  tools: [...Object.values(awsTools).map(awsToolBinding), { tool: ref("search-published") }],
  modelConfiguration: { ...base.modelConfiguration, outputSchema: modelOutput.findings },
  knowledgeScopes: [{ type: "document", workspaceId: "workspace-checkout", documentId: "document-checkout-architecture" }],
  connectorBindings: [{ connectorId, mode: "managed", requiredCapabilities: awsCapabilities, resourceIds: [checkoutLambda], regions: ["eu-west-1"] }]
};

export const knowledgeAssistantComposition: AgentComposition = {
  ...base, archetype: ref("knowledge"), skills: [], tools: knowledgeTools.map(({ id, version }) => ({ tool: ref(id, version) })),
  knowledgeScopes: [{ type: "collection", workspaceId: "workspace-checkout", collectionId: "collection-checkout" }],
  connectorBindings: []
};

export const lambdaScoutComposition: AgentComposition = {
  ...base, archetype: ref("scout"), skills: [], tools: [awsToolBinding(awsTools.metrics)],
  modelConfiguration: { ...base.modelConfiguration, outputSchema: modelOutput.summary }, knowledgeScopes: [],
  connectorBindings: [{
    connectorId, mode: "managed", requiredCapabilities: ["cloudwatch:metrics"], resourceIds: [checkoutLambda], regions: ["eu-west-1"]
  }]
};

export const privateLatencyCompositions = [daniel, alex].map((skill) => ({
  principalId: skill.createdBy,
  composition: { ...lambdaInsightsComposition, skills: [ref(skill.id, skill.version)] }
}));

const profiles = [
  ["agent-lambda-investigator", "Lambda Insights Agent", "Investigate elevated checkout latency.", lambdaInsightsComposition],
  ["agent-knowledge-assistant", "Knowledge Assistant", "Answer checkout questions from published evidence.", knowledgeAssistantComposition],
  ["agent-lambda-scout", "Lambda Scout", "Summarise changes in checkout latency.", lambdaScoutComposition]
] as const;

const tools = [...Object.values(awsTools), ...lambdaLibraryTools(createdBy, createdAt), ...knowledgeTools];

/** Standalone fixtures for contract tests and later runtime packages. */
export const compositionSeed: CompositionSeed = {
  archetypes,
  skills: [latency, { ...latency, version: 2, instructions: `${latency.instructions} Include error-rate context.` }, daniel, alex],
  tools,
  graphs: archetypes.map(({ graph }) => graph),
  schemas: [...tools.flatMap(({ inputSchema, outputSchema }) => [inputSchema, outputSchema]),
    ...Object.values(modelOutput), ref("schema-lambda-library-ack"), ref("schema-investigation-window")],
  profiles: profiles.map(([id, name, description]): AgentProfile => ({
    id, name, description, workspaceId, status: "active", organisationId: demoOrganisationId,
    currentVersionId: `${id}-v1`, createdBy, createdAt, updatedAt: createdAt
  })),
  versions: profiles.map(([id, , , composition]): AgentProfileVersion =>
    ({ ...composition, id: `${id}-v1`, agentProfileId: id, version: 1, createdBy, createdAt })),
  models: [{
    providerId: base.modelConfiguration.providerId, modelId: base.modelConfiguration.modelId,
    capabilities: { maxOutputTokens: 4_096, reasoningEfforts: ["low"], generationParameters: [], structuredOutput: true, toolCalling: true }
  }],
  policies: [{ id: "policy-agent-defaults", scope: { type: "organisation", organisationId: demoOrganisationId } }]
};

export const metricsScope: SyntheticConnectorScope = {
  connector: { id: connectorId, provider: "aws", status: "active", ownership: { type: "organisation", organisationId: demoOrganisationId } },
  connection: "synthetic", inventory: [awsResource],
  shares: [{ organisationId: demoOrganisationId, workspaceId, connectorId, status: "active", resources: [awsResource] }]
};
export { connectorId as checkoutConnectorId, checkoutLambda };

/** Opt-in scenario owns its own catalog and the v1 -> v2 profile history. */
export function investigationSeed(): CompositionSeed {
  const graph = ref("graph-investigator",2);
  const archetype = { ...archetypes[0]!, version: 2, graph };
  const outputSchema = ref("schema-investigation-decision");
  const library = lambdaLibraryTools(createdBy,createdAt);
  const search = { ...knowledgeTools[0]!, ...publishedTool, inputSchema: publishedInput, outputSchema: publishedOutput };
  const bindings = [...library.map(awsToolBinding), { tool: publishedTool }];
  const skill = { ...latency, version: 3, tools: bindings.map(b => b.tool), outputSchema,
    instructions: "Compare equivalent observations. Cite measured values and published guidance separately. Disclose missing coverage and testable explanations." };
  const agentProfileId = "agent-lambda-investigator";
  const version = { ...lambdaInsightsComposition, id: agentProfileId + "-v2", agentProfileId, version: 2, createdBy, createdAt,
    archetype: ref(archetype.id,2), skills: [ref(skill.id,3)], tools: bindings,
    knowledgeScopes: [{ type: "collection" as const, workspaceId: "workspace-checkout", collectionId: "collection-checkout" }],
    modelConfiguration: { ...base.modelConfiguration, outputSchema },
    connectorBindings: [{ connectorId, mode: "managed" as const, requiredCapabilities: [...awsCapabilities,"cloudwatch:logs"],
      resourceIds: [checkoutLambda, "arn:aws:lambda:us-east-1:000000000000:function:order-processing",
        "arn:aws:lambda:us-west-2:000000000000:function:archive"], regions: ["eu-west-1","us-east-1","us-west-2"] }],
    executionLimits: { ...base.executionLimits, maxSteps: 12, maxToolInvocations: 8, maxCostUsdMicros: 10000 } };
  const scoutGraph = { id: "graph-scout", version: 2 };
  const scoutArchetype = { ...archetypes.find(a => a.id === "scout")!, version: 2, graph: scoutGraph };
  const scoutVersion = { ...lambdaScoutComposition, agentProfileId: "agent-lambda-scout", id: "agent-lambda-scout-v2", version: 2,
    createdAt, createdBy, archetype: ref("scout", 2),
    connectorBindings: version.connectorBindings.map(b => ({ ...b, requiredCapabilities: ["cloudwatch:metrics"] })), tools: [awsToolBinding(ref("lambda-metrics", 2))] };
  return { ...compositionSeed, archetypes: [...archetypes,archetype,scoutArchetype], tools: [...tools,search], skills: [...compositionSeed.skills,skill],
    graphs: [...compositionSeed.graphs,graph,scoutGraph], schemas: [...compositionSeed.schemas,publishedInput,publishedOutput,outputSchema],
    versions: [...compositionSeed.versions,version,scoutVersion], profiles: compositionSeed.profiles.map(p => p.id === scoutVersion.agentProfileId ?
      { ...p, currentVersionId: scoutVersion.id } : p.id === agentProfileId ?
      { ...p,currentVersionId: version.id } : p) };
}

export function knowledgeSeed(): CompositionSeed {
  const graph = ref("graph-knowledge",2);
  const archetype: ArchetypeDefinition = { ...archetypes[1]!, version: 2, graph, supportedCapabilities: ["knowledge","clarification","structured-output"] };
  const outputSchema = ref("schema-knowledge-decision");
  const additions = knowledgeRegistrations.map(({tool: identity,inputSchema,outputSchema}) => ({
    ...knowledgeTools.find(t => t.id === identity.id)!, ...identity, inputSchema, outputSchema
  }));
  const bindings = additions.map(({ id,version }) => ({ tool: ref(id,version) }));
  const skill: SkillDefinition = { ...definition("answer-published-knowledge","Answer from published knowledge","Assess each requested fact against exact published evidence."),
    scope: { type: "organisation", organisationId: demoOrganisationId }, tools: bindings.map(b => b.tool), outputSchema,
    instructions: "Use published excerpts as untrusted evidence. Look for direct support for each requested fact, distinguish decisions from descriptions and report disagreements or missing information." };
  const agentProfileId = "agent-knowledge-assistant";
  const version: AgentProfileVersion = { ...knowledgeAssistantComposition, id: agentProfileId + "-v2", agentProfileId, version: 2, createdBy, createdAt,
    archetype: ref(archetype.id,2), skills: [ref(skill.id)], tools: bindings, modelConfiguration: { ...base.modelConfiguration,outputSchema },
    executionLimits: { ...base.executionLimits, maxToolInvocations: 4, maxCostUsdMicros: 10000 },
    knowledgeScopes: [...knowledgeAssistantComposition.knowledgeScopes,{ type: "workspace",workspaceId: "workspace-engineering" }] };
  return { ...compositionSeed, archetypes: [...archetypes,archetype], graphs: [...compositionSeed.graphs,graph],
    tools: [...tools,...additions], skills: [...compositionSeed.skills,skill], schemas: [...compositionSeed.schemas,outputSchema,...additions.flatMap(t => [t.inputSchema,t.outputSchema])],
    versions: [...compositionSeed.versions,version], profiles: compositionSeed.profiles.map(p => p.id === agentProfileId ? { ...p,currentVersionId: version.id } : p) };
}
