import { githubAgentReadId,githubAgentReads,githubReadCapability,githubReadCatalogue,githubReadEffect,githubReadLimits,githubReadVersion,
  type GitHubAgentReadId } from "@agentcontext/contracts/github-reads";
import { ToolAttemptOutcomeDto,ToolInvocationInputDto } from "@agentcontext/contracts/execution";
import { ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";
import { IamState,MongoExecutionTools,PersistenceError,currentExecutionPolicy,fingerprint,
  type Attribution,type GitHubDisclosureChannel,type MongoExecutionStore,type TransactionContext } from "@agentcontext/adapters-mongodb";
import { prepareExecutionInvocations,type ProtectedToolGateway } from "@agentcontext/application/execution";
import type { ToolDefinition,VersionedReference } from "@agentcontext/domain";
import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";
import type { ExecutionFence,ExecutionRecord,ToolAttemptReceipt } from "@agentcontext/domain/execution";
import type { ExecutableTool,ExecutionToolLedger,ProtectedToolResult,ReadToolAdapter,ToolAdapterRequest } from "@agentcontext/ports/execution";
import type { CompositionDefinitions,RuntimeApprovals } from "@agentcontext/ports";

type RepositoryTool = { id: GitHubAgentReadId;version: typeof githubReadVersion };
const unavailable = (): never => { throw new PersistenceError("not_found"); };

export type DurableGitHubControls = {
  connectorId: string;
  gateway: ProtectedToolGateway;
  approvals?: RuntimeApprovals;
  disclose?: GitHubDisclosureChannel;
  retrieve(execution: ExecutionRecord,actor: Attribution,receipt: ToolAttemptReceipt,connectorId: string,
    tool: VersionedReference): Promise<ProtectedToolResult | null>;
};

export async function githubExecutionPin(tx: TransactionContext,actor: Attribution,execution: ExecutionRecord,connectorId: string) {
  const { workspaceId } = actor, snapshot = execution.compositionSnapshot;
  const [binding] = snapshot.connectorBindings;
  if (execution.trigger || snapshot.connectorBindings.length !== 1 || binding?.connectorId !== connectorId ||
    !binding.resourceIds.length || binding.regions !== undefined || binding.requiredCapabilities.length !== 1 ||
    binding.requiredCapabilities[0] !== githubReadCapability || !snapshot.tools.length || snapshot.tools.some(tool =>
      tool.connectorId !== connectorId || !githubAgentReadId(tool.tool.id) || tool.tool.version !== githubReadVersion)) return unavailable();
  const state = new IamState(tx,actor.organisationId);
  const mode = await state.one("workspace_modes",{ workspaceId,mode: binding.mode,status: "active" });
  const connector = mode && await state.one("connector_activations",{ workspaceId,id: connectorId,mode: mode.mode,status: "active" });
  const share = binding.mode === "managed" && await state.one("connector_shares",{ workspaceId,connectorId,status: "active" });
  const credential = connector?.githubEnrollment && await state.one("connector_credentials",{
    "binding.provider": "github","binding.connectorId": connectorId,"binding.originId": connector.originId,
    "binding.workspaceId": binding.mode === "managed" ? null : workspaceId,revokedAt: null,activeVersion: { $ne: null }
  });
  if (!mode || !connector || !credential || binding.resourceIds.some(id =>
    !connector.resources.some(r => r.member.kind === "repository" && r.member.providerResourceId === id) ||
    (binding.mode === "managed" && !(share && share.githubRepositoryIds?.some(repo => String(repo) === id))))) return unavailable();
  for (const { tool } of snapshot.tools) {
    const definition = await state.one("exec_definitions",{ workspaceId,kind: "tool","value.id": tool.id,"value.version": tool.version });
    const parsed = ToolDefinitionDto.safeParse(definition?.value);
    if (!parsed.success || parsed.data.status !== "active" || parsed.data.sideEffect !== "read-only") return unavailable();
  }
  const [latestPolicy] = await tx.collection("exec_policies").page({ organisationId: actor.organisationId,workspaceId },{ epoch: -1 },1);
  return fingerprint([mode.authorityRevision,mode.dependencyRevision,connector,share,credential.revision,latestPolicy?.epoch ?? 0]);
}

export function workerGitHub(store: MongoExecutionStore,execution: ExecutionRecord,lease: ExecutionFence,catalogue: CompositionDefinitions,
  control: DurableGitHubControls) {
  const ledgerEffects = new MongoExecutionTools(store,lease,async (u,intent) => {
    if (!u.row.authorityRole || !githubAgentReadId(intent.tool.id) || !intent.resource || intent.connectorId !== control.connectorId) return unavailable();
    const decision = await currentExecutionPolicy(u.tx,{
      ...u.scope,generation: u.scope.simulationGeneration,role: u.row.authorityRole,principalId: u.row.principalId,
      agentProfileId: execution.agentProfileId,profileVersionId: execution.compositionSnapshot.agentProfileVersionId,
      graph: execution.compositionSnapshot.graph,tool: intent.tool,invocationId: intent.invocationId,resource: intent.resource,
      connectorId: intent.connectorId,argumentHash: intent.argumentsHash,attemptId: null,capability: githubReadCapability
    },u.now);
    if (decision.effect === "deny") return unavailable();
    return { approvalRequired: decision.effect === "approval-required",validUntil: Math.min(u.row.authorityUntil,decision.validUntil ?? Infinity) };
  });
  const prepare = prepareExecutionInvocations(execution,catalogue,{ intentInput: ToolInvocationInputDto,tool: ToolDefinitionDto });
  const ledger: ExecutionToolLedger = {
    invocationBudget: () => ledgerEffects.invocationBudget(),
    recordedIntent: async occurrence => ledgerEffects.find(await prepare.invocationFor(occurrence)),
    async ensureIntent(raw) { const intent = await prepare.prepare(raw); return typeof intent === "string" ? { status: intent } : ledgerEffects.ensureIntent(intent); },
    admitAttempt: (id,revision) => ledgerEffects.claim(id,revision),
    recordOutcome: (receipt,revision,value) => ledgerEffects.settle(receipt,revision,ToolAttemptOutcomeDto.parse(value)),
    async recover(raw,revision) {
      const intent = await prepare.prepare(raw);
      if (typeof intent === "string") return { status: intent };
      const current = await ledgerEffects.find(intent.invocationId);
      if (!current || current.revision !== revision || current.idempotencyKey !== intent.idempotencyKey) return { status: "stale_revision" };
      return ledgerEffects.recover(intent.invocationId);
    },
    retainLateEvidence: (receipt,evidence) => ledgerEffects.retainLateEvidence(receipt,evidence)
  };
  return { ledger,approvals: control.approvals,tools: control.gateway.forDurableReadExecution(execution,control.approvals),effects: {
    markIssue: unavailable,publish: unavailable,
    async retrieve(invocationId: string,ref: string) {
      const record = await ledgerEffects.find(invocationId),attempt = record?.attempts.at(-1);
      if (!record || !attempt || record.status !== "succeeded" || ref !== "tool:"+attempt.attemptId ||
        record.connectorId !== control.connectorId) return null;
      const receipt = { invocationId: attempt.invocationId,attemptId: attempt.attemptId,ordinal: attempt.ordinal,fence: attempt.fence };
      const result = await control.retrieve(execution,store.actor,receipt,control.connectorId,record.tool);
      if (!result || result.attemptId !== attempt.attemptId || result.argumentHash !== record.argumentsHash ||
        result.connectorId !== record.connectorId || fingerprint(result.tool) !== fingerprint(record.tool) ||
        fingerprint(result.resource) !== fingerprint(record.resource) || !githubAgentReadId(record.tool.id)) return null;
      const validated = githubReadCatalogue[record.tool.id].result.safeParse(result.value);
      return validated.success ? { ...result,value: validated.data } : null;
    }
  } };
}

/** Register only for a host with an authenticated, durable GitHub workload channel. */
export function githubToolRegistrations(attribution: Pick<ToolDefinition,"createdAt" | "createdBy">,
  execute: (tool: RepositoryTool,request: ToolAdapterRequest,receipt: ToolAttemptReceipt,
  timeoutMs: number,signal: AbortSignal) => Promise<unknown>) {
  return githubAgentReads.map(id => {
    const tool: RepositoryTool = { id,version: githubReadVersion };
    const { args,result } = githubReadCatalogue[id];
    const definition: ToolDefinition = {
      ...tool,...attribution,status: "active",sideEffect: githubReadEffect,timeoutMs: githubReadLimits.actionMs,maxAttempts: 1,
      name: id,description: "Read an explicitly authorized GitHub repository.",
      inputSchema: { id: id+".input",version: githubReadVersion },outputSchema: { id: id+".output",version: githubReadVersion },
      capabilities: ["external-read"],connectorRequirement: { providerId: "github",capabilities: [githubReadCapability] }
    };
    const entry: ExecutableTool = {
      tool,inputSchema: definition.inputSchema,outputSchema: definition.outputSchema,adapterId: id,
      provider: "github",capability: githubReadCapability,capabilities: definition.capabilities,
      accepts: input => args.safeParse(input).success,
      resource(input) {
        const parsed = args.safeParse(input);
        if (!parsed.success) throw new ToolGatewayError("INVALID_ARGUMENTS");
        return { kind: "single",target: { id: String(parsed.data.repositoryId) } };
      },
      rawOutput: result,project: value => value
    };
    const adapter: ReadToolAdapter = {
      id,capability: githubReadCapability,
      async prepare() { throw new ToolGatewayError("INVALID_RECEIPT"); },
      executeAdmitted: (request,receipt,timeoutMs,signal) => execute(tool,request,receipt,timeoutMs,signal)
    };
    return { definition,entry,adapter,schemas: [{ reference: definition.inputSchema,schema: args },
      { reference: definition.outputSchema,schema: result }] };
  });
}
