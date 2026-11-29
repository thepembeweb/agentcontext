import { isJiraCreate, type WriteOperationBinding, type WriteObservation } from "@agentcontext/domain";
import { ApprovalConsumptionCommittedError, canonicalJson, sha256, type ToolPolicyDecision, type ModelJson, type ModelJsonObject, type ToolDefinition, type VersionedReference } from "@agentcontext/domain";
import { GraphExecutionError, maxInventoryScope, toolResourceKey, type ExecutionRecord, type ToolAttemptOutcome, type ToolAttemptReceipt } from "@agentcontext/domain/execution";
import { ToolGatewayError, type ToolRejection } from "@agentcontext/domain/tool-gateway";
import type { AuthorisationService, AuthorisationWriteProof, Clock, ModelScheduler,
  MembershipRepository, ToolPolicyAuthority, OrganisationRepository, WorkspaceDirectory } from "@agentcontext/ports";
import type { CurrentToolConnectors, ExecutionGraphAccess, ToolGateway, ToolGatewayContext, ToolResource,
  ToolResultStore, ExecutableTool } from "@agentcontext/ports/execution";
import type { AuditService, PolicyAuditStage } from "./audit";
import { ModelDeadline, ModelInterrupted } from "./model-deadline";
import { ToolRegistry, sameToolVersion } from "./tool-registry";
import { toolResourceScope } from "./tool-resource";

type Decoder<T> = { safeParse(input: unknown): { success: true; data: T } | { success: false } };
type Dispatch = Parameters<ToolGateway["dispatch"]>[1];

function toolResourceKeyOrNull(resource: ToolResource | undefined) {
  return resource ? JSON.stringify([toolResourceKey(resource), resource.members?.map(toolResourceKey)]) : null;
}

function freezeJson(value: ModelJson): void {
  if (typeof value !== "object" || value === null) return;
  Object.freeze(value);
  for (const child of Object.values(value)) freezeJson(child);
}
export interface ToolGatewayDependencies {
  readonly observeWrite?: (e: ExecutionRecord, receipt: ToolAttemptReceipt, evidence: import("@agentcontext/domain/execution").ToolOutcomeEvidence) => Promise<unknown>;
  readonly writeEvent?: (binding: WriteOperationBinding, type: import("@agentcontext/domain").WriteActivity, effectId?: string) => void;
  readonly approvals: () => import("@agentcontext/ports").RuntimeApprovals;
  readonly approvalPreview: (tool: VersionedReference, args: ModelJsonObject) => import("@agentcontext/domain").ApprovalPreview;
  readonly catalog: { readTool(tool: VersionedReference): ToolDefinition | null; toolAccessRevision(): number };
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
  readonly scheduler: ModelScheduler;
  readonly audit: AuditService;
  readonly codecs: { definition: Decoder<ToolDefinition>; args: Decoder<ModelJsonObject>; bounded: Decoder<ModelJson> };
}
export class ProtectedToolGateway implements ToolGateway {
  constructor(private readonly deps: ToolGatewayDependencies) {}

  supports(definition: ToolDefinition) {
    try { if (this.deps.registry.internal(definition)) return true; this.deps.registry.resolve(definition); return true; } catch { return false; }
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
    const deadline = new ModelDeadline(this.deps.clock, this.deps.scheduler, context.access.timeAllowance().deadlineMs, context.signal);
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
    const { deadlineMs, remainingMs } = access.timeAllowance();
    return deadlineMs - remainingMs;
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
    if (internal) {
      const valid = await internal.authorise(e);
      return { role, connectorId: null, eligible: () => [], resolve: (_r: ToolResource): never => { throw new ToolGatewayError("RESOURCE_SCOPE"); },
        current: (time: number) => version === this.deps.catalog.toolAccessRevision() && valid(time) && proofs.every(p => this.deps.proofCurrent(p,time)) };
    }
    proofs.push(await getProof("connector:read", "connector", binding.connectorId!));
    const resolved = await toolResourceScope(e, def, this.deps);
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
  /** Trusted worker entry. Reconstruct the operation from canonical arguments and the registered selection. */
  private async verifyProposal(access: ExecutionGraphAccess, intent: import("@agentcontext/domain/execution").ToolInvocationRecord, input: ModelJsonObject) {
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
    citation: import("@agentcontext/domain").ApprovalCitation | null, reviewer?: string) {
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
    return { role: allowed.role, current: (time: number) => allowed.current(time) && (!citationCurrent || citationCurrent(time)),
      decision: this.policy(execution, allowed, def, intent.resource, intent.argumentsHash, intent.invocationId, intent.attempts.at(-1)?.attemptId ?? null) };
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
    await this.deps.audit.record({ organisationId: e.organisationId, workspaceId: e.workspaceId, actorId: e.principalId,
      requestId: e.correlationId, resourceType: "tool", resourceId: pinned?.id ?? null, action, outcome,
      metadata: { correlationId: e.id, policyStage: stage, ...(policy && { policyEpoch: policy.epoch,
        policyEffect: policy.effect, policyReason: policy.reason, policyEvaluatedAt: policy.evaluatedAt }),
        ...(policy?.governing && { policyId: policy.governing.id, policyRevision: policy.governing.version }), ...(pinned && { toolVersion: pinned.version }), reasonCode: reason,
        ...(correlated && { invocationId: receipt.invocationId, attemptId: receipt.attemptId }) } });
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
    let stage: PolicyAuditStage = "preparation";
    let decision: ToolPolicyDecision | undefined;
    try {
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
      deadline = new ModelDeadline(this.deps.clock, this.deps.scheduler, expires, context.signal);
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
        const timerRemaining = timer.check();
        const { nowMs } = admission();
        if (!allowed.current(nowMs)) throw new ToolGatewayError("TOOL_PERMISSION");
        if (publication && !publication.current(nowMs)) throw new ToolGatewayError("RESULT_ACCESS");
        const remaining = Math.min(timerRemaining, expires - nowMs);
        if (remaining <= 0) throw new ToolGatewayError("TOOL_TIMEOUT");
        decision = policy(nowMs);
        if (approvalId) {
          if (decision.effect !== "approval-required") {
            this.enforce(decision);
            throw new ToolGatewayError("TOOL_APPROVAL_REQUIRED");
          }
          if (boundary === "publication" && !evidenceCurrent?.(nowMs)) throw new ToolGatewayError("RESULT_ACCESS");
        } else this.enforce(decision);
        return remaining;
      };
      verify("preparation");
      const issue = internal ? () => internal.read(e, args) : external && adapterRequest ?
        await timer.run(() => external.adapter.kind === "write" ? external.adapter.prepareWrite(writeBinding!,args,timer.signal) : external.adapter.prepare(adapterRequest, timer.signal)) : null;
      if (!issue) throw new ToolGatewayError("RESOURCE_SCOPE");
      await timer.run(() => this.audit(e, "tool:dispatch", "success", tool, "ALLOWED", receipt, "preparation", decision));
      const raw = await timer.run(async () => {
        let response: Promise<unknown> | undefined;
        const claimAndIssue = () => {
          const timeoutMs = verify("issue");
          if (!this.deps.results.claim(e, receipt)) throw new ToolGatewayError("INVALID_RECEIPT", { effect: "unknown", code: "unobserved" });
          issued = true;
          try {
            response = issue(timeoutMs, timer.signal).then(async value => {
              adapterReturned = true;
              if (!write && (interrupted || acknowledgementLost)) await context.retainLate(receipt, { effect: "completed" });
              return value;
            });
            // Observe rejection even if the enclosing consumption acknowledgement subsequently fails.
            void response.catch(() => {});
          } finally {
            void this.audit(e, "tool:issue", "success", tool, "ISSUED", receipt, "issue", decision).catch(() => {});
          }
          return undefined;
        };
        if (approvalId) {
          const use = await this.deps.approvals().consume(context.access, approvalId, receipt, args, claimAndIssue);
          if (use.kind !== "recorded") throw new ToolGatewayError("INVALID_RECEIPT", { effect: "unknown", code: "unobserved" });
        } else claimAndIssue();
        if (!response) throw new ToolGatewayError("UNKNOWN_OUTCOME");
        return response;
      });
      responseAccepted = true;
      stage = "publication";
      decision = undefined;
      const bounded = this.deps.codecs.bounded.safeParse(raw);
      if (!bounded.success || JSON.stringify(raw).length > 65_536) throw new ToolGatewayError("INVALID_OUTPUT");
      const decoded = (internal?.output ?? external!.entry.rawOutput).safeParse(bounded.data);
      if (!decoded.success) throw new ToolGatewayError("INVALID_OUTPUT");
      if (external?.adapter.kind === "write") {
        if (!writeBinding || !external.adapter.confirms(writeBinding,decoded.data)) throw new ToolGatewayError("INVALID_OUTPUT");
        confirmedRef = decoded.data.issue.issueId;
      }
      const projected = internal ? decoded : external!.output.safeParse(external!.entry.project(decoded.data, adapterRequest!));
      const value = projected.success && this.deps.codecs.bounded.safeParse(projected.data);
      if (!value || !value.success) throw new ToolGatewayError("INVALID_OUTPUT");
      const publication = await timer.run(() => this.authority(e, def, false, revision));
      if (resource) publication.resolve(resource);
      for (const member of resource?.members ?? []) publication.resolve(member);
      if (approvalId) evidenceCurrent = await this.deps.approvals().evidence(e, receipt.invocationId, receipt.attemptId, approvalId);
      verify("publication", publication);
      const contentCurrent = internal && await timer.run(() => internal.authorise(e, value.data, false));
      await timer.run(() => this.audit(e, "tool:result", "success", tool, "VALIDATED", receipt, "publication", decision));
      if (contentCurrent && !contentCurrent(this.now(context.access))) throw new ToolGatewayError("RESULT_ACCESS");
      verify("publication", publication);
      const ref = "tool:" + receipt.attemptId;
      this.deps.results.put(e, receipt.invocationId, ref, { tool, connectorId: allowed.connectorId, resource,
        ...(approvalId && { approvalId }), attemptId: receipt.attemptId, argumentHash: hash, value: value.data });
      void this.audit(e, "tool:result", "success", tool, "PUBLISHED", receipt, "publication", decision).catch(() => {});
      return { effect: "completed", resultRef: ref, ...(confirmedRef && { externalRef: confirmedRef }) };
    } catch (failure) {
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
      if (writeBinding) await this.observeWrite(e,receipt.invocationId);
      const evidence: ToolAttemptOutcome = write && (issued || failure instanceof ApprovalConsumptionCommittedError) ?
        { effect: "unknown", code: interrupted ? "timeout" : "unobserved" } : responseAccepted ? { effect: "completed-failure", code: "rejected" } :
        issued ? { effect: "unknown", code: reason === "TOOL_TIMEOUT" ? "timeout" : reason === "TOOL_CANCELLED" ? "cancelled" : "unobserved" } :
          err instanceof ToolGatewayError ? err.evidence : { effect: "not-executed", code: "rejected" };
      const auditReason = err instanceof GraphExecutionError && !(err instanceof ToolGatewayError) ? err.code : reason;
      await this.audit(e, issued ? "tool:result" : "tool:dispatch", issued ? "failure" : "denied",
        request.tool, auditReason, receipt, stage,
        reason === "TOOL_POLICY_DENIED" || reason === "TOOL_APPROVAL_REQUIRED" ? decision : undefined).catch(() => {});
      if (err instanceof GraphExecutionError && !(err instanceof ToolGatewayError) &&
          (err.code === "EXECUTION_TIMEOUT" || err.code === "EXECUTION_LEASE_LOST" || err.code === "AUTHORIZATION_REVOKED")) {
        await context.retainLate(receipt, !write && adapterReturned ? { effect: "completed" } : evidence);
        throw err;
      }
      throw new ToolGatewayError(reason, evidence);
    } finally { deadline?.dispose(); }
  }

  /** Operational lookup is scoped by persisted consumption, even after cancellation or revocation. */
  async observeWrite(e: ExecutionRecord, invocationId: string) {
    const original = this.deps.approvals().consumedWrite?.(e,invocationId);
    if (!original) return null;
    const {binding,receipt} = original;
    const adapter = this.deps.registry.writeObserver(binding.tool);
    if (!adapter) return null;
    this.deps.writeEvent?.(binding,"write-reconciliation-attempted");
    let observation: WriteObservation;
    try { observation = adapter.reconcile(binding); } catch { observation = { status:"unknown" }; }
    if (observation.status === "confirmed" && !adapter.confirms(binding,observation.effect) ||
        observation.status === "absent" && (!adapter.confirmsAbsence(binding) || JSON.stringify(observation.binding) !== JSON.stringify(binding))) observation = {status:"unknown"};
    this.deps.writeEvent?.(binding,observation.status === "unknown" ? "write-reconciliation-unresolved" : observation.status === "absent" ? "write-reconciliation-absent" : "write-reconciliation-confirmed",
      observation.status === "confirmed" ? observation.effect.issue.issueId : undefined);
    if (observation.status !== "unknown") await this.deps.observeWrite?.(e,receipt,observation.status === "confirmed" ?
      {effect:"completed",externalRef:observation.effect.issue.issueId} : {effect:"not-executed",code:"rejected",externalRef:binding.operationKey});
    return {binding,observation};
  }

  async reconcile(context: ToolGatewayContext, invocationId: string, revision: number) {
    const {access} = context, e = this.deps.execution(access);
    const observed = await this.observeWrite(e,invocationId);
    if (!observed || observed.observation.status === "unknown") return false;
    const {binding:b,observation} = observed, def = this.definition(b.tool), executable = this.deps.registry.resolve(def);
    if (executable.adapter.kind !== "write") return false;
    const allowed = await this.authority(e,def,false,this.deps.catalog.toolAccessRevision());
    const resource = {id:b.projectId};
    allowed.resolve(resource);
    const evidence = await this.deps.approvals().evidence(e,invocationId,b.attemptId,b.approvalId);
    const current = (at: number) => allowed.current(at) && evidence(at) && allowed.connectorId === b.connectorId;
    if (!current(this.now(access))) throw new ToolGatewayError("RESULT_ACCESS");
    if (observation.status === "absent") return access.reconcileWrite?.(b,revision,
      {effect:"not-executed",code:"rejected",externalRef:b.operationKey},current,()=>{}) ?? false;
    if (!executable.entry.rawOutput.safeParse(observation.effect).success) return false;
    const validated = executable.output.safeParse({issue:observation.effect.issue,reconciled:true});
    const value = validated.success && this.deps.codecs.bounded.safeParse(validated.data);
    if (!value || !value.success) return false;
    const resultRef = "tool:" + b.attemptId;
    const prior = this.deps.results.get(e,invocationId,resultRef);
    if (prior) {
      const direct = this.deps.codecs.bounded.safeParse({issue:observation.effect.issue,reconciled:false});
      if (prior.approvalId !== b.approvalId || !sameToolVersion(prior.tool,b.tool) || prior.argumentHash !== b.argumentHash ||
          prior.connectorId !== b.connectorId || prior.attemptId !== b.attemptId || toolResourceKeyOrNull(prior.resource) !== toolResourceKeyOrNull(resource) ||
          !direct.success || (canonicalJson(prior.value) !== canonicalJson(direct.data) && canonicalJson(prior.value) !== canonicalJson(value.data))) return false;
    }
    return access.reconcileWrite?.(b,revision,{effect:"completed",externalRef:observation.effect.issue.issueId,resultRef},current,() => {
      if (!prior) this.deps.results.put(e,invocationId,resultRef,{
        approvalId:b.approvalId,argumentHash:b.argumentHash,tool:b.tool,connectorId:b.connectorId,resource,attemptId:b.attemptId,value:value.data});
    }) ?? false;
  }

  async retrieve(context: ToolGatewayContext, id: string, ref: string): Promise<ModelJson> {
    const e = this.deps.execution(context.access);
    const record = this.deps.results.get(e, id, ref);
    if (!record || ref !== "tool:" + record.attemptId) throw new ToolGatewayError("RESULT_ACCESS");
    context.access.checkResult(id, ref, record);
    const receipt = { invocationId: id, attemptId: record.attemptId };
    let evaluationUnavailable = false;
    let decision: ToolPolicyDecision | undefined;
    try {
      const refresh = async () => {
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
      context.access.checkResult(id, ref, record);
      if (!current(this.now(context.access))) {
        if (decision) this.enforce(decision);
        throw new ToolGatewayError(evaluationUnavailable ? "TOOL_POLICY_UNAVAILABLE" : "RESULT_ACCESS");
      }
      this.deps.results.depend(e, id, ref, current, refresh);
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
