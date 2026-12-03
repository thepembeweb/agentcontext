import { evaluateScopedPermission } from "@agentcontext/application";
import { prepareExecutionInvocations, type ProtectedToolGateway } from "@agentcontext/application/execution";
import { MongoExecutionApprovals, MongoExecutionTools, IamState, IamPlatform, PersistenceError, currentExecutionPolicy, fingerprint,
  type Attribution, type ExecutionUnit, type MongoExecutionStore, type TransactionContext } from "@agentcontext/adapters-mongodb";
import { ExecutionLeaseDto, ExecutionRecordDto, ToolInvocationInputDto, ToolAttemptOutcomeDto, ToolAttemptReceiptDto } from "@agentcontext/contracts/execution";
import { JiraCreateInputDto } from "@agentcontext/contracts/jira-write";
import { ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";
import { defaultApprovalRule, isJiraCreate, jiraCreate, jiraProjectId, permitsCredential, WorkspaceRoles, canonicalJson, sha256,
  type ApprovalBinding, type ModelJsonObject, type ToolPolicyContext, type WorkspaceRole } from "@agentcontext/domain";
import type { ExecutionRecord, ExecutionLease, ToolInvocationIntent } from "@agentcontext/domain/execution";
import type { CompositionDefinitions, RuntimeApprovals } from "@agentcontext/ports";
import type { ExecutionToolLedger, ProviderWriteAdapter } from "@agentcontext/ports/execution";

/** Explicit server-owned synthetic connector configuration. The host installs the gateway's fixture services. */
export interface DurableJiraControls {
  connectorId: string;
  projectKey: string;
  provider: ProviderWriteAdapter;
  gateway: ProtectedToolGateway;
}
export type JiraAuthorityControls = Pick<DurableJiraControls,"connectorId"|"projectKey"> & {
  provider: Pick<ProviderWriteAdapter,"id"|"kind"|"guarantee"|"capability">
};
type Subject = Pick<ExecutionUnit,"row" | "scope" | "tx" | "now">;
const deny = (): never => { throw new PersistenceError("not_found"); };

export function matchesJiraInstallation(snapshot: ExecutionRecord["compositionSnapshot"],control: JiraAuthorityControls) {
  const [tool] = snapshot.tools,[binding] = snapshot.connectorBindings;
  return snapshot.graph.id === "graph-workflow" && snapshot.graph.version === 1 &&
    snapshot.tools.length === 1 && tool && isJiraCreate(tool.tool) && tool.connectorId === control.connectorId &&
    snapshot.connectorBindings.length === 1 && binding && binding.connectorId === control.connectorId && binding.mode === "managed" &&
    fingerprint(binding.resourceIds) === fingerprint([jiraProjectId(control.projectKey)]) && fingerprint(binding.requiredCapabilities) === fingerprint([jiraCreate.capability]) &&
    control.provider.id === jiraCreate.adapterId && control.provider.kind === "write" && control.provider.guarantee === jiraCreate.effect && control.provider.capability === jiraCreate.capability;
}
export async function jiraAuthority(tx: TransactionContext, actor: Attribution, record: ExecutionRecord, control: JiraAuthorityControls) {
  const { workspaceId,organisationId,principalId: principal } = actor;
  const connectorId = control.connectorId,projectId = jiraProjectId(control.projectKey);
  if (!matchesJiraInstallation(record.compositionSnapshot,control)) return deny();
  const state = new IamState(tx,organisationId), platform = new IamPlatform(state);
  const mode = await state.one("workspace_modes",{ workspaceId,mode: "managed",status: "active" });
  const activation = await state.one("connector_activations",{ workspaceId,id: connectorId,mode: "managed",status: "active" });
  const share = await state.one("connector_shares",{ workspaceId,connectorId,status: "active" });
  const organisation = await state.organisation(), member = await platform.memberships.findByWorkspaceAndUser(workspaceId,principal);
  if (!mode || !activation || !share || !member || member.status !== "active" || !organisation ||
      organisation.connectorPolicy.restrictions?.allowWrites === false || !permitsCredential(organisation.connectorPolicy,"jira","atlassian-integration",false) ||
      !activation.resources.some(r => r.member.provider === "jira" && r.member.kind === "project" && r.member.providerResourceId === projectId &&
        r.member.region === null && r.capabilities.includes(jiraCreate.capability))) return deny();
  return { dependencyPin: fingerprint([mode.revision,mode.dependencyRevision,mode.authorityRevision,
    activation.id,activation.revision,share.id,share.revision,projectId]),role: member.role };
}

function policyContext(u: Subject,i: ToolInvocationIntent,role: WorkspaceRole): ToolPolicyContext {
  const e = u.row.value,s = e.compositionSnapshot;
  return { organisationId: e.organisationId,workspaceId: e.workspaceId,executionId: e.id,generation: e.simulationGeneration,
    agentProfileId: e.agentProfileId,profileVersionId: s.agentProfileVersionId,principalId: e.principalId,role,graph: s.graph,
    tool: i.tool,invocationId: i.invocationId,argumentHash: i.argumentsHash,resource: i.resource,connectorId: i.connectorId,
    capability: jiraCreate.capability,attemptId: null };
}
async function rule(u: Subject,control: JiraAuthorityControls,intent: ToolInvocationIntent) {
  if (!u.row.authorityRole || intent.resource?.id !== jiraProjectId(control.projectKey) || intent.resource.region || intent.resource.members ||
      !isJiraCreate(intent.tool) || intent.connectorId !== control.connectorId) return deny();
  const decision = await currentExecutionPolicy(u.tx,policyContext(u,intent,u.row.authorityRole),u.now);
  if (decision.effect !== "approval-required") return deny();
  return decision;
}
async function reviewerValidity(u: Subject,state: IamState,control: JiraAuthorityControls,minimumRole: WorkspaceRole,reviewerId?: string) {
  const { workspaceId,organisationId } = u.scope;
  const possible = await u.tx.collection("iam_memberships").page({ organisationId,workspaceId,status: "active",
    role: { $in: WorkspaceRoles.slice(0,WorkspaceRoles.indexOf(minimumRole)+1) },
    userId: reviewerId ?? { $ne: u.row.principalId } },{ userId: 1 },32);
  const platform = new IamPlatform(state), workspace = await state.workspace(workspaceId), organisation = await state.organisation();
  if (!workspace || !organisation) return deny();
  const grants = await platform.grants.listByWorkspace(workspaceId);
  for (const candidate of possible) {
    if (candidate.userId === u.row.principalId) continue;
    const account = await state.account({ id: candidate.userId }), membership = await platform.memberships.findByWorkspaceAndUser(workspaceId,candidate.userId);
    if (!account || !membership || account.user.status !== "active" || account.user.mustChangePassword) continue;
    let validUntil = Number.MAX_SAFE_INTEGER, allowed = true;
    for (const [type,id,action] of [["agent",u.row.value.agentProfileId,"agent:read"],["tool",jiraCreate.tool.id,"tool:read"],["connector",control.connectorId,"connector:read"]] as const) {
      const result = evaluateScopedPermission({ workspace,organisation,user: account.user,membership,grants,action,now: new Date(u.now),
        resource: { type,id,workspaceId } });
      if (!result.decision.allowed) { allowed = false; break; }
      validUntil = Math.min(validUntil,result.validUntil ?? Infinity);
    }
    if (allowed) return validUntil;
  }
  return deny();
}
async function assessProposal(u: Subject,actor: Attribution,control: JiraAuthorityControls,b: ApprovalBinding) {
  const state = new IamState(u.tx,u.scope.organisationId);
  const intent = await state.one("exec_invocations",{ ...u.scope,"value.invocationId": b.invocationId });
  if (!intent || b.preview.operation !== "jira-create-issue@1" || b.preview.parameters.projectKey !== control.projectKey ||
      await sha256(canonicalJson({ ...b.preview.parameters })) !== intent.value.argumentsHash || b.capability !== jiraCreate.capability ||
      b.citation || b.knowledgeScopes.length) return deny();
  const decision = await rule(u,control,intent.value);
  const obligations = [];
  for (const ref of decision.applicable) {
    const policy = await state.one("exec_policy_current",{ workspaceId: u.scope.workspaceId,"value.id": ref.id,"value.revision": ref.version });
    if (!policy) return deny();
    if (policy.value.effect === "approval-required") obligations.push(policy.value);
  }
  if (!obligations.length) return deny();
  const rules = obligations.map(p => p.approval ?? defaultApprovalRule);
  const minimumRole = WorkspaceRoles[Math.min(...rules.map(r => WorkspaceRoles.indexOf(r.minimumRole)))]!;
  const member = await new IamPlatform(state).memberships.findByWorkspaceAndUser(u.scope.workspaceId,actor.principalId);
  if (!member || member.status !== "active") return deny();
  const prior = await state.one("exec_approvals",{ ...u.scope,"value.binding.invocationId": b.invocationId });
  const reviewerId = prior?.value.resolution?.actorId ?? (actor.principalId !== u.row.principalId ? actor.principalId : undefined);
  const validUntil = Math.min(await reviewerValidity(u,state,control,minimumRole,reviewerId),decision.validUntil ?? Infinity);
  return { binding: { ...b,obligations: obligations.map(p => ({ id: p.id,version: p.revision })) },epoch: decision.epoch,
    minimumRole,actorRole: member.role,validUntil,expiresAt: Math.min(validUntil,u.row.deadlineMs!,...rules.map(r => u.now+r.lifetimeMs)) };
}

async function currentConsumption(u: Subject,actor: Attribution,control: JiraAuthorityControls,invocationId: string) {
  const state = new IamState(u.tx,actor.organisationId);
  const approval = await state.one("exec_approvals",{ ...u.scope,"value.binding.invocationId": invocationId,"value.status": "consumed" });
  if (!approval || !approval.value.consumption) return deny();
  const current = await assessProposal(u,actor,control,approval.value.binding);
  if (current.epoch !== approval.value.epoch || fingerprint(current.binding) !== fingerprint(approval.value.binding)) return deny();
  return current.validUntil;
}
export async function jiraDisclosure(tx: TransactionContext,actor: Attribution,e: ExecutionRecord,control: JiraAuthorityControls,time: number) {
  const scope = { organisationId: e.organisationId,workspaceId: e.workspaceId,executionId: e.id,simulationGeneration: e.simulationGeneration };
  const state = new IamState(tx,actor.organisationId), row = await state.one("exec_records",scope);
  if (!row) return deny();
  // The controlled workflow admits one Jira invocation, with one proposal and one approval.
  const approval = await state.one("exec_approvals",scope);
  if (!approval) return e.status === "succeeded" ? deny() : Infinity;
  const u = { tx,row,scope,now: time };
  if (approval.value.status === "consumed") return currentConsumption(u,actor,control,approval.value.binding.invocationId);
  const current = await assessProposal(u,actor,control,approval.value.binding);
  if (approval.value.epoch !== current.epoch || fingerprint(current.binding) !== fingerprint(approval.value.binding)) return deny();
  return current.validUntil;
}

export function durableApprovals(store: MongoExecutionStore,control: DurableJiraControls) {
  return new MongoExecutionApprovals(store,(u,b) => assessProposal(u,store.actor,control,b));
}
export function workerJira(store: MongoExecutionStore,execution: ExecutionRecord,issuedLease: ExecutionLease,catalog: CompositionDefinitions,control: DurableJiraControls) {
  const e = ExecutionRecordDto.parse(execution), lease = Object.freeze(ExecutionLeaseDto.parse(issuedLease));
  const effects = new MongoExecutionTools(store,lease,async (u,i,stage) => {
    const decision = await rule(u,control,i);
    let validUntil = Math.min(u.row.authorityUntil,decision.validUntil ?? Infinity);
    if (stage === "issue" || stage === "result") validUntil = Math.min(validUntil,await currentConsumption(u,store.actor,control,i.invocationId));
    return { approvalRequired: true,validUntil };
  });
  const approvals = durableApprovals(store,control);
  const prepare = prepareExecutionInvocations(e,catalog,{ intentInput: ToolInvocationInputDto,tool: ToolDefinitionDto });
  const ledger: ExecutionToolLedger = {
    invocationBudget: () => effects.invocationBudget(), recordedIntent: async occurrence => effects.find(await prepare.invocationFor(occurrence)),
    async ensureIntent(raw) { const i = await prepare.prepare(raw); return typeof i === "string" ? { status: i } : effects.ensureIntent(i); },
    admitAttempt: (id,revision) => effects.claim(id,revision),
    async recordOutcome(receipt,revision,value) { return effects.settle(receipt,revision,ToolAttemptOutcomeDto.parse(value)); },
    async recover(raw,revision) {
      const i = await prepare.prepare(raw);
      if (typeof i === "string") return { status: i };
      const current = await effects.find(i.invocationId);
      if (!current || current.revision !== revision || current.idempotencyKey !== i.idempotencyKey) return { status: "stale_revision" };
      return effects.recover(i.invocationId);
    },
    retainLateEvidence: (receipt,evidence) => effects.retainLateEvidence(receipt,evidence)
  };
  async function assess(id: string,args: ModelJsonObject) {
    const parameters = JiraCreateInputDto.parse(args);
    const record = await effects.find(id);
    if (!record || parameters.projectKey !== control.projectKey || await sha256(canonicalJson(parameters)) !== record.argumentsHash) return deny();
    const prior = await approvals.lookup(lease,id);
    if (prior) return prior;
    const binding = await store.withExecution(e.id,"tool",async u => {
      const b: ApprovalBinding = { organisationId: e.organisationId, workspaceId: e.workspaceId,generation: e.simulationGeneration,principalId: e.principalId,
        executionId: e.id,agentProfileId: e.agentProfileId,profileVersionId: e.compositionSnapshot.agentProfileVersionId,graph: e.compositionSnapshot.graph,
        tool: record.tool,connectorId: record.connectorId,resource: record.resource ?? null,capability: jiraCreate.capability,invocationId: id,
        argumentHash: record.argumentsHash,hashAlgorithm: record.argumentHashAlgorithm,citation: null,knowledgeScopes: [],obligations: [],
        preview: { operation: "jira-create-issue@1",parameters,issueType: "Task",provider: "synthetic-jira" } };
      return (await assessProposal(u,store.actor,control,b)).binding;
    },lease);
    return approvals.request(lease,binding);
  }
  const runtime: RuntimeApprovals = { assess: (_a,id,args) => assess(id,args),request: (_a,id,args) => assess(id,args),
    async consume(_a,id,input,args,witness) {
      const receipt = ToolAttemptReceiptDto.parse(input);
      const a = await assess(receipt.invocationId,args);
      if (a.id !== id) return deny();
      return approvals.consume(lease,id,receipt,witness);
    },
    async evidence(_e,id,attemptId,approvalId) {
      const a = await approvals.lookup(lease,id);
      return () => !!a && a.id === approvalId && a.consumption?.receipt.attemptId === attemptId;
    }
  };
  const protectedGateway = control.gateway.forDurableExecution(e,runtime,control.provider);
  return { effects,ledger,approvals: runtime,tools: { selectResource: protectedGateway.selectResource.bind(protectedGateway),
    eligible: protectedGateway.eligible.bind(protectedGateway),supports: protectedGateway.supports.bind(protectedGateway),
    retrieve: protectedGateway.retrieve.bind(protectedGateway),dispatch: protectedGateway.dispatch.bind(protectedGateway),
    reconcile: (_ctx: unknown,id: string,rev: number) => effects.reconcile(id,rev,control.provider) } };
}
