import { recordTrace } from "@agentcontext/ports/execution";
import { toolPayloadDecision, guardrailLimits, inspectJson, safeContent, isJiraCreate, sameWriteOperation, type ConsumedWriteOperation, type WriteActivity, type WriteOperationBinding, type WriteObservation } from "@agentcontext/domain";
import { ApprovalConsumptionCommittedError, canonicalJson, sha256, type ToolPolicyDecision, type ModelJson, type ModelJsonObject, type ToolDefinition, type VersionedReference } from "@agentcontext/domain";
import { GraphExecutionError, maxInventoryScope, sameToolAttemptReceipt, toolResourceKey, type ExecutionRecord, type ToolAttemptOutcome, type ToolAttemptReceipt, type ToolOutcomeEvidence } from "@agentcontext/domain/execution";
import { ToolGatewayError, type ToolRejection } from "@agentcontext/domain/tool-gateway";
import type { AuthorisationService, AuthorisationWriteProof, Clock, ModelScheduler,
  MembershipRepository, ToolPolicyAuthority, OrganisationRepository, WorkspaceDirectory } from "@agentcontext/ports";
import type { CurrentToolConnectors, ExecutionGraphAccess, ToolGateway, ToolGatewayContext, ToolResource,
  ToolResultStore, ExecutableTool, ToolEvidenceResult } from "@agentcontext/ports/execution";
import type { AuditService, PolicyAuditStage } from "./audit";
import { ModelDeadline, ModelInterrupted } from "./model-deadline";
import { ToolRegistry, sameToolVersion } from "./tool-registry";
import { toolResourceScope } from "./tool-resource";

type Decoder<T> = { safeParse(input: unknown): { success: true; data: T } | { success: false } };
type Dispatch = Parameters<ToolGateway["dispatch"]>[1];
type WriteDiagnostic = "WRITE_BINDING_UNAVAILABLE" | "WRITE_BINDING_CONFLICT" | "WRITE_LOOKUP_FAILED" |
  "WRITE_CONFIRMATION_FAILED" | "WRITE_EVIDENCE_UNAVAILABLE" | "WRITE_EVIDENCE_CONFLICT" |
  "WRITE_RECONCILIATION_EVENT_FAILED" | "WRITE_PROMOTION_FAILED" | "WRITE_PROMOTION_REJECTED";

function toolResourceKeyOrNull(resource: ToolResource | undefined) {
  return resource ? JSON.stringify([toolResourceKey(resource), resource.members?.map(toolResourceKey)]) : null;
}

function checkPayload(tool: VersionedReference, args: ModelJsonObject) {
  const decision = toolPayloadDecision(tool, args);
  if (decision === "invalid" || decision === "limit") throw new ToolGatewayError("INVALID_ARGUMENTS");
  if (decision !== "allow") throw new ToolGatewayError("TOOL_PAYLOAD_BLOCKED");
}

function freezeJson(value: ModelJson): void {
  if (typeof value !== "object" || value === null) return;
  Object.freeze(value);
  for (const child of Object.values(value)) freezeJson(child);
}
export interface ToolGatewayDependencies {
  readonly backgroundVersion?: (execution: ExecutionRecord) => import("@agentcontext/domain").TriggerVersion | undefined;
  readonly governance: import("./connector-governance").ConnectorGovernance;
  readonly permitsWriteObservation: (binding: WriteOperationBinding) => boolean;
  readonly observeWrite?: (e: ExecutionRecord, receipt: ToolAttemptReceipt, evidence: ToolOutcomeEvidence) => Promise<ToolEvidenceResult>;
  readonly writeEvent?: (binding: WriteOperationBinding, type: WriteActivity, effectId?: string) => void;
  readonly writeDiagnostic?: (binding: WriteOperationBinding, reason: WriteDiagnostic) => void;
  readonly approvals: () => import("@agentcontext/ports").RuntimeApprovals;
  readonly approvalPreview: (tool: VersionedReference, args: ModelJsonObject) => import("@agentcontext/domain").ApprovalPreview;
  readonly catalog: { readTool(tool: VersionedReference): ToolDefinition | null; toolAccessRevision(): number };
  readonly traces?: import("@agentcontext/ports/execution").ExecutionTraceRepository;
  readonly registry: ToolRegistry;
  readonly execution: (access: ExecutionGraphAccess) => ExecutionRecord;
  readonly iam: AuthorisationService;
  readonly policies: ToolPolicyAuthority;
  readonly memberships: MembershipRepository;
  readonly proofCurrent: (proof: AuthorisationWriteProof, time: number) => boolean;
  readonly connectors: CurrentToolConnectors;
  readonly organisations: OrganisationRepository;
  readonly workspaces: WorkspaceDirectory;
  readonly results: ToolResultStore;
  readonly clock: Clock;
  readonly elapsedClock?: Clock;
  readonly scheduler: ModelScheduler;
  readonly audit: AuditService;
  readonly codecs: { definition: Decoder<ToolDefinition>; args: Decoder<ModelJsonObject>; bounded: Decoder<ModelJson> };
}
export class ProtectedToolGateway implements ToolGateway {
  constructor(private readonly deps: ToolGatewayDependencies,
    private readonly protectedRead?: (tool: VersionedReference) => boolean) {}

  /** Installed only by the trusted durable host with the protected read workload. */
  forDurableProtectedReads(execution: ExecutionRecord, approvals: import("@agentcontext/ports").RuntimeApprovals,
    accepts: (tool: VersionedReference) => boolean, task?: import("@agentcontext/domain").TriggerVersion) {
    return new ProtectedToolGateway({ ...this.deps, execution: () => execution, approvals: () => approvals,
      ...(task && { backgroundVersion: claimed => claimed.id === execution.id ? task : undefined }) }, accepts);
  }

  forDurableExecution(execution: ExecutionRecord, approvals: import("@agentcontext/ports").RuntimeApprovals,
    provider: import("@agentcontext/ports/execution").ProviderWriteAdapter) {
    const tool = execution.compositionSnapshot.tools[0]?.tool;
    if (!tool || this.deps.registry.writeObserver(tool) !== provider) throw new ToolGatewayError("WRITE_DISABLED");
    return new ProtectedToolGateway({ ...this.deps, execution: () => execution, approvals: () => approvals });
  }

  supports(definition: ToolDefinition) {
    try { if (this.deps.registry.internal(definition)) return true; this.deps.registry.resolve(definition); return true; } catch { return false; }
  }

  forDurableReadExecution(execution: ExecutionRecord, approvals?: import("@agentcontext/ports").RuntimeApprovals) {
    return new ProtectedToolGateway({ ...this.deps,execution: () => execution,...(approvals && { approvals: () => approvals }) });
  }
  private shape(entry: ExecutableTool, args: ModelJsonObject) {
    return typeof entry.resource === "function" ? entry.resource(args) : { kind: "single" as const, target: entry.resource };
  }
  private checkArguments(input: import("@agentcontext/ports").ModelSchema, args: ModelJsonObject) {
    const parsed = input.safeParse(args);
    const bounded = parsed.success && this.deps.codecs.args.safeParse(parsed.data);
    if (!bounded || !bounded.success || canonicalJson(bounded.data) !== canonicalJson(args)) throw new ToolGatewayError("INVALID_ARGUMENTS");
  }
  async selectResource(context: ToolGatewayContext, tool: VersionedReference, args: ModelJsonObject): Promise<ToolResource | undefined> {
    checkPayload(tool, args);
    const execution = this.deps.execution(context.access);
    if (this.deps.registry.isInternal(tool)) {
      const op = this.deps.registry.internal(this.definition(tool));
      if (!op) throw new ToolGatewayError("UNREGISTERED_TOOL");
      this.checkArguments(op.input,args);
      return undefined;
    }
    // Fixed selections are immutable registry data. Dispatch validates their current authority.
    const entry = this.deps.registry.entry(tool);
    if (typeof entry.resource !== "function") return structuredClone(entry.resource);
    const revision = this.deps.catalog.toolAccessRevision(), def = this.definition(tool);
    const registration = this.deps.registry.resolve(def);
    this.checkArguments(registration.input,args);
    if (!entry.accepts(args)) throw new ToolGatewayError("INVALID_ARGUMENTS");
    const request = entry.resource(args);
    const deadline = new ModelDeadline(this.deps.elapsedClock ?? this.deps.clock, this.deps.scheduler, context.access.timeAllowance().deadlineMs, context.signal);
    try {
      const allowed = await deadline.run(() => this.authority(execution, def, false, revision));
      const eligible = request.kind === "inventory" ? allowed.eligible() : [];
      const members = request.kind === "inventory" ? eligible.filter(r => !request.region || r.region === request.region)
        .map(({ id, region }) => ({ id, region })) : undefined;
      const anchor = request.kind === "single" ? request.target : members?.[0] ?? eligible[0];
      if (!anchor || (members && members.length > maxInventoryScope)) throw new ToolGatewayError("RESOURCE_SCOPE");
      const resolved = allowed.resolve(anchor);
      if (!allowed.current(this.now(context.access))) throw new ToolGatewayError("TOOL_PERMISSION");
      return { id: resolved.id, region: resolved.region, ...(members && { members }) };
    } catch (error) {
      if (error instanceof ModelInterrupted) throw new ToolGatewayError(error.code === "timeout" ? "TOOL_TIMEOUT" : "TOOL_CANCELLED");
      throw error;
    } finally { deadline.dispose(); }
  }
  private definition(tool: VersionedReference) {
    const raw = this.deps.catalog.readTool(tool);
    if (!raw) {
      try { this.deps.registry.entry(tool); } catch (err) {
        if (err instanceof ToolGatewayError && err.reason === "UNSUPPORTED_VERSION") throw err;
      }
      throw new ToolGatewayError("UNKNOWN_TOOL");
    }
    if (!isJiraCreate(raw) && (raw.sideEffect !== "read-only" || raw.capabilities.includes("external-write"))) throw new ToolGatewayError("WRITE_DISABLED");
    const parsed = this.deps.codecs.definition.safeParse(raw);
    if (!parsed.success || !sameToolVersion(parsed.data, tool)) throw new ToolGatewayError("UNSUPPORTED_VERSION");
    return parsed.data;
  }
  private now(access: ExecutionGraphAccess) {
    access.check();
    return this.deps.clock.now().getTime();
  }
  private async authority(e: ExecutionRecord, def: ToolDefinition, discovery: boolean, version: number, review = false) {
    const { workspaceId, organisationId, principalId } = e;
    const binding = e.compositionSnapshot.tools.find(b => sameToolVersion(b.tool, def));
    const internal = this.deps.registry.internal(def);
    if (!binding || (internal ? !!binding.connectorId || !e.compositionSnapshot.knowledgeScopes.length : !binding.connectorId)) throw new ToolGatewayError("UNPINNED_TOOL");
    const getProof = async (action: "agent:read" | "agent:execute" | "tool:read" | "tool:execute" | "connector:read",
      type: "agent" | "tool" | "connector", id: string) => {
      try { return await this.deps.iam.requireForWrite({ workspaceId, organisationId, principalId,
        requestId: e.correlationId, action, resource: { type, id, workspaceId } }); }
      catch (cause) { throw new ToolGatewayError(type === "connector" ? "CONNECTOR_PERMISSION" : "TOOL_PERMISSION", undefined, { cause }); }
    };
    const proofs = [await getProof(review ? "agent:read" : "agent:execute", "agent", e.agentProfileId)];
    if (discovery) proofs.push(await getProof("tool:read", "tool", def.id));
    proofs.push(await getProof(review ? "tool:read" : "tool:execute", "tool", def.id));
    const membership = await this.deps.memberships.findByWorkspaceAndUser(workspaceId, principalId);
    if (membership?.status !== "active") throw new ToolGatewayError("TOOL_PERMISSION");
    const role = membership.role;
    if (e.trigger && (internal || def.sideEffect !== "read-only")) throw new ToolGatewayError("TOOL_PERMISSION");
    if (internal) {
      const valid = await internal.authorise(e);
      return { role, connectorId: null, eligible: () => [], resolve: (_r: ToolResource): never => { throw new ToolGatewayError("RESOURCE_SCOPE"); },
        current: (time: number) => version === this.deps.catalog.toolAccessRevision() && valid(time) && proofs.every(p => this.deps.proofCurrent(p,time)) };
    }
    proofs.push(await getProof("connector:read", "connector", binding.connectorId!));
    const { adapter } = this.deps.registry.resolve(def);
    const protectedAws = this.protectedRead?.(def) ?? false;
    if (this.protectedRead && def.connectorRequirement?.providerId === "aws" && !protectedAws)
      throw new ToolGatewayError("UNREGISTERED_TOOL");
    const provider = def.connectorRequirement?.providerId;
    const admitted = (provider === "github" || provider === "jira" || provider === "confluence") && adapter.kind !== "write" && !!adapter.executeAdmitted;
    const resolved = await toolResourceScope(e,def,this.deps,protectedAws ? "aws" : admitted ? provider : undefined);
    return { ...resolved, role, current: (time: number) => resolved.current() &&
      version === this.deps.catalog.toolAccessRevision() && proofs.every(p => this.deps.proofCurrent(p, time)) };
  }
  async eligible(context: ToolGatewayContext, tool: VersionedReference, targets?: readonly ToolResource[]) {
    const e = this.deps.execution(context.access);
    try {
      const revision = this.deps.catalog.toolAccessRevision();
      const def = this.definition(tool);
      const allowed = await this.authority(e, def, true, revision);
      if (this.deps.registry.internal(def)) return allowed.current(this.now(context.access));
      const { entry } = this.deps.registry.resolve(def);
      if (typeof entry.resource === "function") {
        if (!allowed.eligible().length) return false;
        for (const target of targets ?? []) allowed.resolve(target);
      } else allowed.resolve(entry.resource);
      return allowed.current(this.now(context.access));
    } catch (err) { if (err instanceof ToolGatewayError) return false; throw err; }
  }

  private policy(e: ExecutionRecord, allowed: Awaited<ReturnType<ProtectedToolGateway["authority"]>>, def: ToolDefinition,
    resource: ToolResource | undefined, argumentHash: string, invocationId: string, attemptId: string | null) {
    return this.deps.policies.prepare({ organisationId: e.organisationId, workspaceId: e.workspaceId, principalId: e.principalId,
      role: allowed.role, agentProfileId: e.agentProfileId, profileVersionId: e.compositionSnapshot.agentProfileVersionId,
      graph: e.compositionSnapshot.graph, generation: e.simulationGeneration, executionId: e.id, tool: { id: def.id, version: def.version },
      connectorId: allowed.connectorId, capability: def.connectorRequirement?.capabilities[0] ?? null, resource, argumentHash,
      invocationId, attemptId });
  }
  /** Disclosure-only proof over the original intent. It has no receipt or dispatch capability. */
  async traceAuthority(e: ExecutionRecord, intent: import("@agentcontext/domain/execution").ToolInvocationRecord,
    historical: import("@agentcontext/domain/execution").TraceWindow["authorities"]) {
    const definition = this.definition(intent.tool);
    const allowed = await this.authority(e, definition, false, this.deps.catalog.toolAccessRevision());
    const policy = this.policy(e, allowed, definition, intent.resource, intent.argumentsHash, intent.invocationId,
      intent.attempts.at(-1)?.attemptId ?? null);
    if (allowed.connectorId !== intent.connectorId) throw new ToolGatewayError("RESULT_ACCESS");
    if (intent.resource) allowed.resolve(intent.resource);
    for (const member of intent.resource?.members ?? []) allowed.resolve(member);
    return (time: number) => {
      if (!allowed.current(time) || policy(time).effect === "deny") return false;
      if (!historical.length) return true;
      const proof = "traceAuthority" in allowed && allowed.traceAuthority?.();
      return !!proof && historical.every(old => old.connectorId === proof.connectorId && old.credentialVersion === proof.credentialVersion &&
        old.delegationIds.every(id => proof.delegationIds.includes(id)) && (old.consentIds ?? []).every(id => proof.consentIds?.includes(id)));
    };
  }

  private tracePolicy(e: ExecutionRecord, stage: PolicyAuditStage, d: ToolPolicyDecision) {
    recordTrace(this.deps.traces, e, "diagnostic", { kind: "policy", stage, invocationId: d.context.invocationId, attemptId: d.context.attemptId,
      epoch: d.epoch, effect: d.effect, reason: d.reason, governing: d.governing, evaluatedAt: d.evaluatedAt, validUntil: d.validUntil });
  }

  private async verifyProposal(access: ExecutionGraphAccess, intent: import("@agentcontext/domain/execution").ToolInvocationRecord, input: ModelJsonObject) {
    checkPayload(intent.tool, input);
    const parsed = this.deps.codecs.args.safeParse(input);
    if (!parsed.success) throw new ToolGatewayError("INVALID_ARGUMENTS");
    const args = structuredClone(parsed.data);
    const def = this.definition(intent.tool);
    const internal = this.deps.registry.internal(def);
    this.checkArguments(internal?.input ?? this.deps.registry.resolve(def).input, args);
    if (!internal && !this.deps.registry.entry(intent.tool).accepts(args)) throw new ToolGatewayError("INVALID_ARGUMENTS");
    if (await sha256(canonicalJson(args)) !== intent.argumentsHash) throw new ToolGatewayError("ARGUMENT_HASH");
    const resource = await this.selectResource({ access, signal: new AbortController().signal, retainLate: async () => {} }, intent.tool, args);
    if (toolResourceKeyOrNull(resource) !== toolResourceKeyOrNull(intent.resource)) throw new ToolGatewayError("RESOURCE_SCOPE");
    return { def, args, citation: internal?.approvalCitation?.(args) ?? null };
  }

  async proposalAuthority(access: ExecutionGraphAccess, intent: import("@agentcontext/domain/execution").ToolInvocationRecord, input: ModelJsonObject) {
    const { citation } = await this.verifyProposal(access, intent, input);
    return this.approvalAuthority(this.deps.execution(access), intent, citation);
  }

  async approvalArguments(access: ExecutionGraphAccess, intent: import("@agentcontext/domain/execution").ToolInvocationRecord, input: ModelJsonObject) {
    const { def, args, citation } = await this.verifyProposal(access, intent, input);
    return { citation, preview: this.deps.approvalPreview(def, args) };
  }

  async approvalAuthority(execution: ExecutionRecord, intent: import("@agentcontext/domain/execution").ToolInvocationRecord,
    citation: import("@agentcontext/domain").ApprovalCitation | null, reviewer?: string, observeDecision = true) {
    const e = reviewer ? { ...execution, principalId: reviewer } : execution;
    const def = this.definition(intent.tool);
    const internal = this.deps.registry.internal(def);
    if (!internal) this.deps.registry.resolve(def);
    const allowed = await this.authority(e, def, false, this.deps.catalog.toolAccessRevision(), reviewer !== undefined);
    if (intent.connectorId !== allowed.connectorId) throw new ToolGatewayError("RESOURCE_SCOPE");
    if (intent.resource) allowed.resolve(intent.resource);
    for (const member of intent.resource?.members ?? []) allowed.resolve(member);
    const exact = internal?.approvalCitationGuard;
    if (Boolean(exact) !== Boolean(citation)) throw new ToolGatewayError("RESOURCE_SCOPE");
    const citationCurrent = exact && citation && await exact(e, citation, reviewer !== undefined);
    const policy = this.policy(execution, allowed, def, intent.resource, intent.argumentsHash, intent.invocationId, intent.attempts.at(-1)?.attemptId ?? null);
    return { role: allowed.role, current: (time: number) => allowed.current(time) && (!citationCurrent || citationCurrent(time)),
      decision: (time: number) => {
        const decision = policy(time);
        if (!reviewer && observeDecision) this.tracePolicy(execution, "preparation", decision);
        return decision;
      } };
  }

  private enforce(decision: ToolPolicyDecision) {
    if (decision.reason === "TOOL_POLICY_DENIED" || decision.reason === "TOOL_APPROVAL_REQUIRED") throw new ToolGatewayError(decision.reason);
  }

  private async audit(e: ExecutionRecord, action: "tool:dispatch" | "tool:issue" | "tool:result" | "tool:retrieve",
    outcome: "success" | "denied" | "failure", tool: VersionedReference, reason: string, receipt: Pick<ToolAttemptReceipt,"invocationId"|"attemptId">,
    stage: PolicyAuditStage, policy?: ToolPolicyDecision) {
    const pinned = e.compositionSnapshot.tools.find(b => sameToolVersion(b.tool, tool))?.tool;
    const correlated = receipt && /^[a-f0-9]{64}$/u.test(receipt.invocationId) &&
      receipt.attemptId.startsWith(receipt.invocationId + ":a") && /^[a-f0-9]{64}:a[1-9][0-9]{0,15}$/u.test(receipt.attemptId);
    try {
      await this.deps.audit.record({ organisationId: e.organisationId, workspaceId: e.workspaceId, actorId: e.principalId,
      requestId: e.correlationId, resourceType: "tool", resourceId: pinned?.id ?? null, action, outcome,
      metadata: { correlationId: e.id, policyStage: stage, ...(policy && { policyEpoch: policy.epoch,
        policyEffect: policy.effect, policyReason: policy.reason, policyEvaluatedAt: policy.evaluatedAt }),
        ...(policy?.governing && { policyId: policy.governing.id, policyRevision: policy.governing.version }), ...(pinned && { toolVersion: pinned.version }), reasonCode: reason,
        ...(correlated && { invocationId: receipt.invocationId, attemptId: receipt.attemptId }) } });
    } catch (error) {
      if (correlated) recordTrace(this.deps.traces, e, "diagnostic", { kind: "audit-unavailable", invocationId: receipt.invocationId, attemptId: receipt.attemptId, stage });
      throw error;
    }
  }

  async dispatch(context: ToolGatewayContext, request: Dispatch): Promise<ToolAttemptOutcome> {
    const e = this.deps.execution(context.access);
    const approvalId = request.approvalId;
    let issued = false, adapterReturned = false, responseAccepted = false, acknowledgementLost = false;
    let deadline: ModelDeadline | undefined;
    const write = isJiraCreate(request.tool);
    let writeBinding: WriteOperationBinding | undefined;
    let confirmedRef: string | undefined;
    let interrupted = false;
    let receipt = request.receipt;
    const guardrail = (reason: "knowledge-withheld" | "output-withheld" | "instruction-flagged") => recordTrace(this.deps.traces, e, "diagnostic", {
      kind: "tool-guardrail", invocationId: receipt.invocationId, attemptId: receipt.attemptId, ruleVersion: 1, reason });
    let stage: PolicyAuditStage = "preparation";
    let decision: ToolPolicyDecision | undefined;
    let issueObservation: (() => void) | undefined;
    const flushIssue = () => { issueObservation?.(); issueObservation = undefined; };
    try {
      checkPayload(request.tool, request.arguments);
      const checked = this.deps.codecs.args.safeParse(request.arguments);
      if (!checked.success) throw new ToolGatewayError("INVALID_ARGUMENTS");
      const args = structuredClone(checked.data);
      receipt = structuredClone(receipt);
      const { tool, resource, idempotencyKey } = structuredClone({
        tool: request.tool, resource: request.resource, idempotencyKey: request.idempotencyKey });
      const revision = this.deps.catalog.toolAccessRevision();
      const def = this.definition(tool);
      const internal = this.deps.registry.internal(def);
      const external = internal ? null : this.deps.registry.resolve(def);
      if (!e.compositionSnapshot.tools.some(b => sameToolVersion(b.tool, tool))) throw new ToolGatewayError("UNPINNED_TOOL");
      if (internal && resource !== undefined) throw new ToolGatewayError("RESOURCE_SCOPE");
      this.checkArguments(internal?.input ?? external!.input,args);
      if (external) {
        if (!external.entry.accepts(args)) throw new ToolGatewayError("INVALID_ARGUMENTS");
        const selected = this.shape(external.entry, args);
        if (!resource || (selected.kind === "single" ?
            resource.members !== undefined || toolResourceKey(resource) !== toolResourceKey(selected.target) :
            resource.members === undefined || resource.members.length > maxInventoryScope ||
            (resource.members.length > 0 && toolResourceKey(resource) !== toolResourceKey(resource.members[0]!)) ||
            resource.members.some((row, index, rows) => (selected.region && row.region !== selected.region) ||
              (index > 0 && toolResourceKey(rows[index - 1]!) >= toolResourceKey(row))))) throw new ToolGatewayError("RESOURCE_SCOPE");
      }
      freezeJson(args);
      for (const row of resource?.members ?? []) Object.freeze(row);
      Object.freeze(resource?.members);
      Object.freeze(resource);
      const hash = await sha256(canonicalJson(args));
      const admission = () => context.access.checkAdmission(receipt, idempotencyKey, tool, resource, hash);
      const { firstAdmissionMs } = admission();
      const expires = Math.min(context.access.timeAllowance().deadlineMs, firstAdmissionMs + def.timeoutMs);
      deadline = new ModelDeadline(this.deps.elapsedClock ?? this.deps.clock, this.deps.scheduler, expires, context.signal);
      const timer = deadline;
      const allowed = await timer.run(() => this.authority(e, def, false, revision));
      if (resource) allowed.resolve(resource);
      const inventory = Object.freeze((resource?.members ?? []).map(row => Object.freeze(allowed.resolve(row))));
      const adapterRequest = external && resource && allowed.connectorId ? Object.freeze({ arguments: args, resource, capability: external.entry.capability,
        connectorId: allowed.connectorId, attemptId: receipt.attemptId, operationKey: idempotencyKey, observedAt: e.createdAt, inventory }) : null;
      if (external?.adapter.kind === "write") {
        if (!approvalId || !resource || !allowed.connectorId) throw new ToolGatewayError("TOOL_APPROVAL_REQUIRED");
        writeBinding = {provider:"synthetic-jira",organisationId:e.organisationId,workspaceId:e.workspaceId,generation:e.simulationGeneration,
          executionId:e.id,connectorId:allowed.connectorId,projectId:resource.id,invocationId:receipt.invocationId,
          operationKey:idempotencyKey,argumentHash:hash,tool,approvalId,attemptId:receipt.attemptId};
      }
      const policy = this.policy(e, allowed, def, resource, hash, receipt.invocationId, receipt.attemptId);
      let evidenceCurrent: ((time: number) => boolean) | undefined;
      const verify = (boundary: PolicyAuditStage, publication?: typeof allowed) => {
        stage = boundary;
        decision = undefined;
        timer.check();
        const { nowMs } = admission();
        const permitted = allowed.current(nowMs);
        const connector = "traceAuthority" in allowed && allowed.traceAuthority ? allowed.traceAuthority() : null;
        const observe = (evaluated?: ToolPolicyDecision) => {
          if (connector) recordTrace(this.deps.traces, e, "diagnostic", { kind: "connector", stage: boundary, ...connector,
            invocationId: receipt.invocationId, attemptId: receipt.attemptId, decision: permitted ? "allowed" : "denied" }, new Date(nowMs).toISOString());
          if (evaluated) this.tracePolicy(e, boundary, evaluated);
        };
        if (boundary === "issue") issueObservation = observe;
        else if (!permitted) observe();
        if (!permitted) throw new ToolGatewayError("TOOL_PERMISSION");
        if (publication && !publication.current(nowMs)) throw new ToolGatewayError("RESULT_ACCESS");

        decision = policy(nowMs);
        const evaluated = decision;
        if (boundary === "issue") issueObservation = () => observe(evaluated);
        else observe(evaluated);
        if (approvalId) {
          if (decision.effect !== "approval-required") {
            this.enforce(decision);
            throw new ToolGatewayError("TOOL_APPROVAL_REQUIRED");
          }
          if (boundary === "publication" && !evidenceCurrent?.(nowMs)) throw new ToolGatewayError("RESULT_ACCESS");
        } else this.enforce(decision);
        return timer.check();
      };
      verify("preparation");
      const provider = def.connectorRequirement?.providerId;
      if ((provider === "github" || provider === "jira" || provider === "confluence") && external && external.adapter.kind !== "write" && external.adapter.executeAdmitted) {
        const adapter = external.adapter;
        if (!context.effects || !adapterRequest || e.trigger) throw new ToolGatewayError("TOOL_PERMISSION");
        await timer.run(() => this.audit(e,"tool:dispatch","success",tool,"ALLOWED",receipt,"preparation",decision));
        if (approvalId) {
          const use = await timer.run(() => this.deps.approvals().consume(context.access,approvalId,receipt,args));
          if (use.kind !== "recorded") throw new ToolGatewayError("INVALID_RECEIPT");
        }
        const timeoutMS = verify("issue");
        issued = true;
        const outcome = await timer.run(() => adapter.executeAdmitted!(adapterRequest,receipt,timeoutMS,timer.signal));
        flushIssue();
        if (!outcome || typeof outcome !== "object" || !("effect" in outcome) || outcome.effect !== "completed" ||
          !("resultRef" in outcome) || outcome.resultRef !== "tool:"+receipt.attemptId) throw new ToolGatewayError("INVALID_OUTPUT");
        return { effect: "completed",resultRef: outcome.resultRef };
      }
      const protectedRead = this.protectedRead?.(tool);
      const protectedDispatch = context.effects?.readProtected;
      if (protectedRead && (!protectedDispatch || !external || !adapterRequest || external.adapter.kind === "write" || e.trigger && !e.background))
        throw new ToolGatewayError("TOOL_PERMISSION");
      const issue = protectedRead ? (timeoutMs: number, signal: AbortSignal) => protectedDispatch!({
        tool, receipt, args, connectorId: adapterRequest!.connectorId, resource: adapterRequest!.resource,
        observedAt: adapterRequest!.observedAt, timeoutMs
      }, signal) : internal ? () => internal.read(e, args, () => guardrail("knowledge-withheld")) : external && adapterRequest ?
        await timer.run(() => external.adapter.kind === "write" ? external.adapter.prepareWrite(writeBinding!,args,timer.signal) : external.adapter.prepare(adapterRequest, timer.signal)) : null;
      if (!issue) throw new ToolGatewayError("RESOURCE_SCOPE");
      await timer.run(() => this.audit(e, "tool:dispatch", "success", tool, "ALLOWED", receipt, "preparation", decision));
      const raw = await timer.run(async () => {
        let response: Promise<unknown> | undefined;
        const claimAndIssue = () => {
          checkPayload(tool, args);
          const timeoutMs = verify("issue");
          if (!context.effects && !this.deps.results.claim(e, receipt)) throw new ToolGatewayError("INVALID_RECEIPT", { effect: "unknown", code: "unobserved" });
          issued = true;
          try {
            response = issue(timeoutMs, timer.signal).then(async value => {
              adapterReturned = true;
              recordTrace(this.deps.traces, e, internal ? "diagnostic" : "provider-response",
                { kind: "gateway", invocationId: receipt.invocationId, attemptId: receipt.attemptId, stage: "response" });
              if (!write && (interrupted || acknowledgementLost)) await context.retainLate(receipt, { effect: "completed" });
              return value;
            });
            // Observe rejection even if the enclosing consumption acknowledgement subsequently fails.
            void response.catch(() => {});
          } finally {
            flushIssue();
            recordTrace(this.deps.traces, e, "committed", { kind: "gateway", invocationId: receipt.invocationId, attemptId: receipt.attemptId, stage: "claimed" });
            if (!write) recordTrace(this.deps.traces, e, internal ? "diagnostic" : "provider-action", { kind: "gateway",
              invocationId: receipt.invocationId, attemptId: receipt.attemptId, stage: internal ? "internal-entered" : "adapter-entered" });
            void this.audit(e, "tool:issue", "success", tool, "ISSUED", receipt, "issue", decision).catch(() => {});
          }
          return undefined;
        };
        if (context.effects) {
          if (approvalId) {
            const use = await this.deps.approvals().consume(context.access, approvalId, receipt, args);
            if (use.kind !== "recorded") throw new ToolGatewayError("INVALID_RECEIPT", { effect: "unknown", code: "unobserved" });
          }
          verify("issue");
          if (!protectedRead && !await context.effects.markIssue(receipt,idempotencyKey,args))
            throw new ToolGatewayError("INVALID_RECEIPT", { effect: "unknown", code: "unobserved" });
          // MongoDB may already have committed the marker if cancellation wins the deadline race.
          issued = true;
          claimAndIssue();
        } else if (approvalId) {
          const use = await this.deps.approvals().consume(context.access, approvalId, receipt, args, claimAndIssue);
          if (use.kind !== "recorded") throw new ToolGatewayError("INVALID_RECEIPT", { effect: "unknown", code: "unobserved" });
        } else claimAndIssue();
        if (!response) throw new ToolGatewayError("UNKNOWN_OUTCOME");
        return response;
      });
      responseAccepted = true;
      if (write) void this.audit(e, "tool:result", "success", request.tool, "WRITE_RESPONSE_OBSERVED", receipt, "publication").catch(() => {});
      stage = "publication";
      decision = undefined;
      const rawDecision = inspectJson(raw, guardrailLimits.providerBytes, { content: write });
      if (rawDecision === "sensitive") throw new ToolGatewayError("OUTPUT_WITHHELD");
      if (rawDecision === "invalid" || rawDecision === "limit") throw new ToolGatewayError("INVALID_OUTPUT");
      const bounded = this.deps.codecs.bounded.safeParse(raw);
      if (!bounded.success) throw new ToolGatewayError("INVALID_OUTPUT");
      const decoded = (internal?.output ?? (protectedRead ? external!.output : external!.entry.rawOutput)).safeParse(bounded.data);
      if (!decoded.success) throw new ToolGatewayError("INVALID_OUTPUT");
      if (external?.adapter.kind === "write") {
        if (!writeBinding || !external.adapter.confirms(writeBinding,decoded.data) ||
            !sameWriteOperation(writeBinding, decoded.data.binding)) throw new ToolGatewayError("INVALID_OUTPUT");
        confirmedRef = decoded.data.issue.issueId;
      }
      const projected = internal || protectedRead ? decoded : external!.output.safeParse(external!.entry.project(decoded.data, adapterRequest!));
      const value = projected.success && this.deps.codecs.bounded.safeParse(projected.data);
      if (!value || !value.success) throw new ToolGatewayError("INVALID_OUTPUT");
      const projection = inspectJson(value.data, guardrailLimits.providerBytes, { content: true });
      if (projection !== "allow" && projection !== "instruction-like") throw new ToolGatewayError("OUTPUT_WITHHELD");
      if (projection === "instruction-like") guardrail("instruction-flagged");
      const publication = await timer.run(() => this.authority(e, def, false, revision));
      if (resource) publication.resolve(resource);
      for (const member of resource?.members ?? []) publication.resolve(member);
      if (approvalId) evidenceCurrent = await this.deps.approvals().evidence(e, receipt.invocationId, receipt.attemptId, approvalId);
      verify("publication", publication);
      const contentCurrent = internal && await timer.run(() => internal.authorise(e, value.data, false));
      await timer.run(() => this.audit(e, "tool:result", "success", tool, projection === "instruction-like" ? "UNTRUSTED_INSTRUCTION_FLAGGED" : "VALIDATED", receipt, "publication", decision));
      if (contentCurrent && !contentCurrent(this.now(context.access))) throw new ToolGatewayError("RESULT_ACCESS");
      verify("publication", publication);
      const ref = "tool:" + receipt.attemptId;
      const result = { tool, connectorId: allowed.connectorId, resource,
        ...(approvalId && { approvalId }), attemptId: receipt.attemptId, argumentHash: hash, value: value.data };
      const outcome = { effect: "completed" as const, resultRef: ref, ...(confirmedRef && { externalRef: confirmedRef }) };
      if (context.effects) {
        const effects = context.effects;
        if (protectedRead) await timer.run(() => effects.publish(receipt,outcome,result,
          { signal: timer.signal, remainingMS: () => timer.signal.aborted ? 0 : timer.check() }));
        else await effects.publish(receipt,outcome,result);
      } else this.deps.results.put(e, receipt.invocationId, ref, result);
      recordTrace(this.deps.traces, e, "committed", { kind: "gateway", invocationId: receipt.invocationId, attemptId: receipt.attemptId, stage: "published" });
      void this.audit(e, "tool:result", "success", tool, "PUBLISHED", receipt, "publication", decision).catch(() => {});
      return outcome;
    } catch (failure) {
      flushIssue();
      const err = failure instanceof ApprovalConsumptionCommittedError ? failure.cause : failure;
      if (failure instanceof ApprovalConsumptionCommittedError) {
        // Local observation of callback entry is weaker than an observed adapter return.
        acknowledgementLost = true;
        if (!write && adapterReturned) await context.retainLate(receipt, { effect: "completed" });
      }
      interrupted = err instanceof ModelInterrupted;
      const reason: ToolRejection = err instanceof ToolGatewayError ? err.reason : err instanceof ModelInterrupted ?
        (err.code === "cancelled" ? "TOOL_CANCELLED" : "TOOL_TIMEOUT") :
        err instanceof GraphExecutionError ? "INVALID_RECEIPT" : issued ? "UNKNOWN_OUTCOME" : "AUDIT_UNAVAILABLE";
      // An interruption can win the deadline race even after the adapter has returned.
      // Keep observed completion separate from the interrupted attempt's publishable outcome.
      if (!write && interrupted && adapterReturned && !responseAccepted) await context.retainLate(receipt, { effect: "completed" });
      const evidence: ToolAttemptOutcome = write && (issued || failure instanceof ApprovalConsumptionCommittedError) ?
        { effect: "unknown", code: reason === "OUTPUT_WITHHELD" ? "output-withheld" : reason === "TOOL_CANCELLED" ? "cancelled" : reason === "TOOL_TIMEOUT" ? "timeout" : "unobserved" } : responseAccepted ? { effect: "completed-failure", code: "rejected" } :
        issued ? { effect: "unknown", code: reason === "TOOL_TIMEOUT" ? "timeout" : reason === "TOOL_CANCELLED" ? "cancelled" : "unobserved" } :
          err instanceof ToolGatewayError ? err.evidence : { effect: "not-executed", code: "rejected" };
      if (reason === "OUTPUT_WITHHELD") guardrail("output-withheld");
      if (context.effects && writeBinding && evidence.effect === "unknown") {
        if (confirmedRef) await context.retainLate(receipt,{ effect: "completed",externalRef: confirmedRef });
      } else if (writeBinding && evidence.effect === "unknown") {
        const original = { binding: writeBinding, receipt };
        if (confirmedRef) await this.retainWriteEvidence(e, original, { effect: "completed", externalRef: confirmedRef });
        else await this.observeWrite(e, receipt.invocationId, original);
      }
      const auditReason = err instanceof GraphExecutionError && !(err instanceof ToolGatewayError) ? err.code : reason;
      await this.audit(e, issued ? "tool:result" : "tool:dispatch", issued ? "failure" : "denied",
        request.tool, auditReason, receipt, stage,
        reason === "TOOL_POLICY_DENIED" || reason === "TOOL_APPROVAL_REQUIRED" ? decision : undefined).catch(() => {});
      if (err instanceof GraphExecutionError && !(err instanceof ToolGatewayError) &&
          (err.code === "EXECUTION_TIMEOUT" || err.code === "EXECUTION_LEASE_LOST" || err.code === "AUTHORIZATION_REVOKED")) {
        if (!write) await context.retainLate(receipt, adapterReturned ? { effect: "completed" } : evidence);
        throw err;
      }
      throw new ToolGatewayError(reason, evidence);
    } finally { deadline?.dispose(); }
  }

  private diagnoseWrite(binding: WriteOperationBinding, reason: WriteDiagnostic) {
    try { this.deps.writeDiagnostic?.(binding, reason); } catch { /* Diagnostic delivery is best effort. */ }
  }

  private recordWriteEvent(binding: WriteOperationBinding, type: WriteActivity, effectId?: string) {
    try { this.deps.writeEvent?.(binding, type, effectId); }
    catch { this.diagnoseWrite(binding, "WRITE_RECONCILIATION_EVENT_FAILED"); }
  }

  private async retainWriteEvidence(e: ExecutionRecord, { binding, receipt }: ConsumedWriteOperation, evidence: ToolOutcomeEvidence) {
    try {
      const retained = await this.deps.observeWrite?.(e, receipt, evidence);
      if (retained === "retained" || retained === "unchanged") return retained;
      this.diagnoseWrite(binding, retained === "conflict" ? "WRITE_EVIDENCE_CONFLICT" : "WRITE_EVIDENCE_UNAVAILABLE");
    } catch { this.diagnoseWrite(binding, "WRITE_EVIDENCE_UNAVAILABLE"); }
    return null;
  }

  /** Operational lookup is scoped by persisted consumption, even after cancellation or revocation. */
  async observeWrite(e: ExecutionRecord, invocationId: string, expected?: ConsumedWriteOperation, active = () => true):
    Promise<(ConsumedWriteOperation & { observation: WriteObservation }) | null> {
    if (!active()) return null;
    let original: ConsumedWriteOperation | null | undefined;
    try { original = this.deps.approvals().consumedWrite?.(e, invocationId); }
    catch {
      if (expected) this.diagnoseWrite(expected.binding, "WRITE_BINDING_UNAVAILABLE");
      return null;
    }
    if (!original) return null;
    const { binding: b, receipt } = original;
    if (b.invocationId !== invocationId || b.executionId !== e.id || b.organisationId !== e.organisationId ||
        b.workspaceId !== e.workspaceId || b.generation !== e.simulationGeneration || b.attemptId !== receipt.attemptId ||
        receipt.invocationId !== invocationId || (expected && (!sameWriteOperation(expected.binding, b) ||
          !sameToolAttemptReceipt(expected.receipt, receipt)))) {
      this.diagnoseWrite(expected?.binding ?? b, "WRITE_BINDING_CONFLICT");
      return null;
    }
    const unresolved = () => ({ binding: b, receipt, observation: { status: "unknown" as const } });
    if (!this.deps.permitsWriteObservation(b)) return unresolved();
    const adapter = this.deps.registry.writeObserver(b.tool);
    if (!adapter) return null;
    this.recordWriteEvent(b, "write-reconciliation-attempted");
    let observation: WriteObservation = { status: "unknown" };
    try { observation = adapter.reconcile(b); }
    catch { this.diagnoseWrite(b, "WRITE_LOOKUP_FAILED"); }
    try {
      if (observation.status === "confirmed") {
        const parsed = this.deps.registry.entry(b.tool).rawOutput.safeParse(observation.effect);
        if (!parsed.success || !adapter.confirms(b, parsed.data) || !sameWriteOperation(b, parsed.data.binding)) throw new Error("Invalid write confirmation");
        observation = { status: "confirmed", effect: parsed.data };
      } else if (observation.status === "absent" && (!sameWriteOperation(b, observation.binding) || !adapter.confirmsAbsence(b))) {
        throw new Error("Invalid write refusal");
      }
    } catch {
      this.diagnoseWrite(b, "WRITE_CONFIRMATION_FAILED");
      observation = { status: "unknown" };
    }
    if (!active()) return null;
    if (observation.status === "unknown") {
      this.recordWriteEvent(b, "write-reconciliation-unresolved");
      return unresolved();
    }
    const effectId = observation.status === "confirmed" ? observation.effect.issue.issueId : undefined;
    const retained = await this.retainWriteEvidence(e, original, observation.status === "confirmed" ?
      { effect: "completed", externalRef: effectId } : { effect: "not-executed", code: "rejected", externalRef: b.operationKey });
    if (!retained) return unresolved();
    if (retained === "retained" && active()) this.recordWriteEvent(b,
      observation.status === "confirmed" ? "write-reconciliation-confirmed" : "write-reconciliation-absent", effectId);
    return { ...original, observation };
  }

  async reconcile(context: ToolGatewayContext, invocationId: string, revision: number) {
    const {access} = context, e = this.deps.execution(access);
    const observed = await this.observeWrite(e,invocationId);
    if (!observed || observed.observation.status === "unknown") return false;
    try { return await this.promoteWrite(access, e, observed, observed.observation, revision); }
    catch (error) {
      if (error instanceof GraphExecutionError && !(error instanceof ToolGatewayError)) throw error;
      this.diagnoseWrite(observed.binding, "WRITE_PROMOTION_FAILED");
      return false;
    }
  }

  private async promoteWrite(access: ExecutionGraphAccess, e: ExecutionRecord, original: ConsumedWriteOperation,
    observation: Exclude<WriteObservation, { status: "unknown" }>, revision: number) {
    const { binding: b } = original, def = this.definition(b.tool), executable = this.deps.registry.resolve(def);
    const { invocationId } = b;
    if (executable.adapter.kind !== "write") return false;
    const allowed = await this.authority(e,def,false,this.deps.catalog.toolAccessRevision());
    const resource = {id:b.projectId};
    allowed.resolve(resource);
    const evidence = await this.deps.approvals().evidence(e,invocationId,b.attemptId,b.approvalId);
    const current = (at: number) => allowed.current(at) && evidence(at) && allowed.connectorId === b.connectorId;
    if (!current(this.now(access))) throw new ToolGatewayError("RESULT_ACCESS");
    const promote = (outcome: ToolAttemptOutcome, publish: () => void) => {
      const promoted = access.reconcileWrite?.(original, revision, outcome, current, publish) ?? false;
      if (!promoted) this.diagnoseWrite(b, "WRITE_PROMOTION_REJECTED");
      return promoted;
    };
    if (observation.status === "absent") return promote(
      {effect:"not-executed",code:"rejected",externalRef:b.operationKey},()=>{});
    const validated = executable.output.safeParse({issue:observation.effect.issue,reconciled:true});
    const value = validated.success && this.deps.codecs.bounded.safeParse(validated.data);
    if (!value || !value.success || !safeContent(value.data, guardrailLimits.providerBytes)) return false;
    const resultRef = "tool:" + b.attemptId;
    const prior = this.deps.results.get(e,invocationId,resultRef);
    if (prior) {
      const direct = this.deps.codecs.bounded.safeParse({issue:observation.effect.issue,reconciled:false});
      if (prior.approvalId !== b.approvalId || !sameToolVersion(prior.tool,b.tool) || prior.argumentHash !== b.argumentHash ||
          prior.connectorId !== b.connectorId || prior.attemptId !== b.attemptId || toolResourceKeyOrNull(prior.resource) !== toolResourceKeyOrNull(resource) ||
          !direct.success || (canonicalJson(prior.value) !== canonicalJson(direct.data) && canonicalJson(prior.value) !== canonicalJson(value.data))) return false;
    }
    return promote({effect:"completed",externalRef:observation.effect.issue.issueId,resultRef},() => {
      if (!prior) this.deps.results.put(e,invocationId,resultRef,{
        approvalId:b.approvalId,argumentHash:b.argumentHash,tool:b.tool,connectorId:b.connectorId,resource,attemptId:b.attemptId,value:value.data});
    });
  }

  async retrieve(context: ToolGatewayContext, id: string, ref: string): Promise<ModelJson> {
    const e = this.deps.execution(context.access);
    const record = context.effects ? await context.effects.retrieve(id,ref) : this.deps.results.get(e, id, ref);
    if (!record || ref !== "tool:" + record.attemptId) throw new ToolGatewayError("RESULT_ACCESS");
    if (!context.effects) context.access.checkResult(id, ref, record);
    const receipt = { invocationId: id, attemptId: record.attemptId };
    let evaluationUnavailable = false;
    let decision: ToolPolicyDecision | undefined;
    try {
      const refresh = async () => {
        if (!safeContent(record.value, guardrailLimits.providerBytes)) throw new ToolGatewayError("OUTPUT_WITHHELD");
        const revision = this.deps.catalog.toolAccessRevision();
        const def = this.definition(record.tool);
        const internal = this.deps.registry.internal(def);
        if (!internal) this.deps.registry.resolve(def);
        const allowed = await this.authority(e, def, false, revision);
        if (record.resource) allowed.resolve(record.resource);
        for (const member of record.resource?.members ?? []) allowed.resolve(member);
        const policy = this.policy(e, allowed, def, record.resource, record.argumentHash, id, record.attemptId);
        if (allowed.connectorId !== record.connectorId) throw new ToolGatewayError("RESULT_ACCESS");
        const approved = record.approvalId && await this.deps.approvals().evidence(e, id, record.attemptId, record.approvalId);
        const initialTime = this.deps.clock.now().getTime();
        if (!allowed.current(initialTime)) throw new ToolGatewayError("RESULT_ACCESS");
        decision = policy(initialTime);
        const permitted = (d: ToolPolicyDecision, time: number) => approved ? d.effect === "approval-required" && approved(time) : d.effect === "allow";
        if (!permitted(decision, initialTime)) return () => false;
        const content = internal && await internal.authorise(e, record.value, true);
        const current = (time: number) => {
          decision = undefined;
          evaluationUnavailable = false;
          if (!allowed.current(time) || (content && !content(time))) return false;
          try {
            decision = policy(time);
            return permitted(decision, time);
          } catch { evaluationUnavailable = true; return false; }
        };
        return current;
      };
      const current = await refresh();
      if (!record.approvalId && decision) this.enforce(decision);
      await this.audit(e, "tool:retrieve", "success", record.tool, "AUTHORISED", receipt, "consumption", decision);
      if (!context.effects) context.access.checkResult(id, ref, record);
      if (!current(this.now(context.access))) {
        if (decision) this.enforce(decision);
        throw new ToolGatewayError(evaluationUnavailable ? "TOOL_POLICY_UNAVAILABLE" : "RESULT_ACCESS");
      }
      if (context.effects) {
        const verified = await context.effects.retrieve(id,ref);
        if (!verified || verified.attemptId !== record.attemptId || verified.argumentHash !== record.argumentHash ||
            canonicalJson(verified.value) !== canonicalJson(record.value) || !current(this.now(context.access))) throw new ToolGatewayError("RESULT_ACCESS");
      } else this.deps.results.depend(e, id, ref, current, refresh);
      if (decision) this.tracePolicy(e, "consumption", decision);
      recordTrace(this.deps.traces, e, "committed", { kind: "gateway", invocationId: id, attemptId: record.attemptId, stage: "consumed" });
      void this.audit(e, "tool:retrieve", "success", record.tool, "CONSUMED", receipt, "consumption", decision).catch(() => {});
      return record.value;
    } catch (err) {
      const reason = err instanceof ToolGatewayError ? err.reason : "RESULT_ACCESS";
      await this.audit(e, "tool:retrieve", "denied", record.tool, reason, receipt, "consumption",
        reason === "TOOL_POLICY_DENIED" || reason === "TOOL_APPROVAL_REQUIRED" ? decision : undefined).catch(() => {});
      throw err instanceof GraphExecutionError ? err : new ToolGatewayError("RESULT_ACCESS");
    }
  }
}
