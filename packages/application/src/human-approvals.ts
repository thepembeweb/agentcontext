import { safeTraceObserver } from "@agentcontext/ports/execution";
import { eligibleToolPayload } from "@agentcontext/domain";
import { isJiraCreate, jiraCreate, approvalDescriptions, ApprovalConsumptionCommittedError, defaultApprovalRule, effectiveApprovalStatus, WorkspaceRoles, type ApprovalBinding, type ApprovalCitation,
  type ApprovalWitnessState, type ConsumedWriteOperation, type HumanApproval, type ModelJsonObject } from "@agentcontext/domain";
import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";
import { AuthorisationDeniedError } from "./authorisation";
import { GraphExecutionError, sameToolAttemptReceipt, type CheckpointScope, type ExecutionRecord, type ToolAttemptReceipt } from "@agentcontext/domain/execution";
import type { ApprovalMutation, ApprovalRepository, ApprovalSubject, ApprovalSubjectReader, RuntimeApprovals, AuthorisationService, AuthorisationWriteProof,
  CompositionRepository, IdGenerator, MembershipRepository, ToolPolicyRepository, WorkspaceDirectory } from "@agentcontext/ports";
import type { ExecutionGraphAccess } from "@agentcontext/ports/execution";
import type { AuditService } from "./audit";
import { AuthenticationError } from "./authentication";
import { withSkillReadProof } from "./execution-skill-access";
import type { ProtectedToolGateway } from "./protected-tool-gateway";
import { PlatformConflictError, PlatformNotFoundError, type RequestActor } from "./workspaces";

type Resolution = Pick<NonNullable<HumanApproval["resolution"]>, "decision" | "reason" | "expectedRevision">;
interface Dependencies {
  repo: ApprovalRepository;
  traceLost?(binding: ApprovalBinding): void;
  onConsumptionReplay?(execution: ExecutionRecord, row: HumanApproval, receipt: ToolAttemptReceipt): void;
  onCommitted?(row: HumanApproval, at: string, auditId: string): void;
  onWriteConsumed?(operation: ConsumedWriteOperation): void;
  subject: ApprovalSubjectReader;
  execution(access: ExecutionGraphAccess): ExecutionRecord;
  gateway: Pick<ProtectedToolGateway, "approvalArguments" | "approvalAuthority" | "proposalAuthority">;
  policies: ToolPolicyRepository;
  catalog: CompositionRepository;
  memberships: MembershipRepository;
  workspaces: WorkspaceDirectory;
  generationCurrent(): boolean;
  iam: AuthorisationService;
  current(proof: AuthorisationWriteProof, time: number): boolean;
  generation(): number;
  now(): number;
  remainingDuration(execution: ExecutionRecord): number;
  binding(raw: unknown): ApprovalBinding;
  resolution(raw: unknown): Resolution;
  receipt(raw: unknown): ToolAttemptReceipt;
  ids: IdGenerator;
  audit: AuditService;
}
const hidden = () => new PlatformNotFoundError("Approval unavailable");
class ApprovalStateConflict extends PlatformConflictError {}
const conflict = () => new ApprovalStateConflict("Approval state or authority changed");
const scopeOf = (e: ExecutionRecord): CheckpointScope => ({ executionId: e.id, workspaceId: e.workspaceId, organisationId: e.organisationId, simulationGeneration: e.simulationGeneration });
const actorOf = (e: ExecutionRecord): RequestActor => ({ principalId: e.principalId, organisationId: e.organisationId, requestId: e.correlationId });
const eligibleRole = (role: typeof WorkspaceRoles[number], minimum: typeof role) => WorkspaceRoles.indexOf(role) <= WorkspaceRoles.indexOf(minimum);

/** A failed dependency or a racing IAM revision is retryable. Only an actual denial establishes lost access. */
export function approvalAuthorityUnavailable(error: unknown): boolean {
  if (error instanceof ToolGatewayError) {
    return error.cause !== undefined ? approvalAuthorityUnavailable(error.cause) : error.reason !== "TOOL_POLICY_UNAVAILABLE";
  }
  return error instanceof AuthorisationDeniedError || error instanceof PlatformNotFoundError || error instanceof ApprovalStateConflict;
}

export class HumanApprovals implements RuntimeApprovals {
  constructor(private readonly d: Dependencies) {}

  private rows(org: string, ws: string) { return this.d.repo.list(org, ws, this.d.generation()); }
  private subject(row: HumanApproval) {
    const b = row.binding;
    const op = this.d.subject({ organisationId: b.organisationId, workspaceId: b.workspaceId, simulationGeneration: b.generation, executionId: b.executionId }, b.invocationId);
    if (!op) throw hidden();
    return op;
  }
  private status(row: HumanApproval) {
    const b = row.binding;
    const status = effectiveApprovalStatus(row, this.d.now(), this.d.policies.epoch(b.organisationId, b.workspaceId));
    if (status !== "pending" && status !== "approved") return status;
    const { execution, invocation } = this.subject(row);
    if (this.d.remainingDuration(execution) <= 0) return "expired";
    return execution.cancellationRequestedAt || !["running", "waiting-human", "queued"].includes(execution.status) ||
      !["pending", "running"].includes(invocation.status) ? "invalidated" : status;
  }
  private async requester(op: ApprovalSubject, citation: ApprovalCitation | null) {
    const e = op.execution, actor = actorOf(e);
    const authority = await this.d.gateway.approvalAuthority(e, op.invocation, citation);
    const agent = await this.d.iam.requireForWrite({ ...actor, workspaceId: e.workspaceId, action: "agent:execute",
      resource: { type: "agent", id: e.agentProfileId, workspaceId: e.workspaceId } });
    const proof = await withSkillReadProof(agent, this.d.iam, this.d.catalog, actor, e.workspaceId, e.compositionSnapshot.skills);
    return { decision: authority.decision, current: (time: number) => op.current() && authority.current(time) && this.d.current(proof, time) &&
      e.compositionSnapshot.skills.every(s => this.d.catalog.skillAvailable?.(s) !== false) };
  }
  private async review(op: ApprovalSubject, row: Pick<HumanApproval, "minimumRole" | "binding">, principal: string) {
    if (principal === op.execution.principalId) throw hidden();
    const authority = await this.d.gateway.approvalAuthority(op.execution, op.invocation, row.binding.citation, principal);
    if (!eligibleRole(authority.role, row.minimumRole)) throw hidden();
    return authority.current;
  }
  private async independentReviewer(op: ApprovalSubject, row: Pick<HumanApproval, "minimumRole" | "binding">, limit = Infinity) {
    let checked = 0, deferred = false;
    for (const member of await this.d.memberships.listByWorkspace(op.execution.workspaceId)) {
      if (member.status !== "active" || member.userId === op.execution.principalId || !eligibleRole(member.role, row.minimumRole)) continue;
      if (checked++ >= limit) return "deferred" as const;
      try {
        const guard = await this.review(op, row, member.userId);
        if (guard(this.d.now())) return guard;
      } catch (error) { if (!approvalAuthorityUnavailable(error)) deferred = true; }
    }
    return deferred ? "deferred" as const : null;
  }

  private async operation(op: ApprovalSubject, operation: Pick<ApprovalBinding, "citation" | "preview">) {
    const { citation, preview } = operation;
    if (preview.operation === "jira-create-issue@1" && !eligibleToolPayload(op.invocation.tool, preview.parameters)) throw conflict();
    const { execution: e, invocation: i } = op;
    if (!e.startedAt || e.cancellationRequestedAt || !["running","waiting-human"].includes(e.status) ||
        !["running","pending"].includes(i.status) || (i.effect !== "read-only" && !(isJiraCreate(i.tool) && i.effect === jiraCreate.effect))) throw conflict();
    const proof = await this.requester(op, citation);
    const initial = this.d.now(), decision = proof.decision(initial);
    if (decision.effect !== "approval-required" || !decision.governing) throw conflict();
    const rows = this.d.policies.policies(e.organisationId, e.workspaceId);
    const obligations = decision.applicable.flatMap(ref => {
      const r = rows.find(p => p.id === ref.id && p.revision === ref.version);
      if (!r) throw conflict();
      return r.effect === "approval-required" ? [r] : [];
    });
    if (!obligations.length) throw conflict();
    const rules = obligations.map(p => p.approval ?? defaultApprovalRule);
    const minimumRole = WorkspaceRoles[Math.min(...rules.map(r => WorkspaceRoles.indexOf(r.minimumRole)))]!;
    const deadline = initial + this.d.remainingDuration(e);
    const expires = Math.min(deadline, ...rules.map(r => initial + r.lifetimeMs),
      ...obligations.map(p => p.expiresAt ? Date.parse(p.expiresAt) : Infinity));
    const b = decision.context;
    const binding = this.d.binding({ organisationId: e.organisationId, workspaceId: e.workspaceId, generation: b.generation, principalId: e.principalId,
      executionId: e.id, agentProfileId: e.agentProfileId, profileVersionId: b.profileVersionId, graph: b.graph, invocationId: i.invocationId, tool: i.tool,
      argumentHash: i.argumentsHash, hashAlgorithm: i.argumentHashAlgorithm, preview, connectorId: i.connectorId, capability: b.capability,
      resource: i.resource ?? null, knowledgeScopes: i.connectorId ? [] : e.compositionSnapshot.knowledgeScopes, citation,
      obligations: obligations.map(p => ({ id: p.id, version: p.revision })) });
    const current = (time: number) => {
      if (time >= expires || !proof.current(time)) return false;
      const now = proof.decision(time);
      return now.epoch === decision.epoch && now.effect === "approval-required" &&
        binding.obligations.every(ref => now.applicable.some(p => p.id === ref.id && p.version === ref.version));
    };
    if (!current(initial)) throw conflict();
    return { binding, epoch: decision.epoch, minimumRole, expiresAt: new Date(expires).toISOString(), current };
  }
  private async worker(access: ExecutionGraphAccess, invocationId: string, args: ModelJsonObject) {
    const e = this.d.execution(access);
    const op = this.d.subject(scopeOf(e), invocationId);
    if (!op || op.execution.id !== e.id || op.execution.principalId !== e.principalId ||
        op.execution.workspaceId !== e.workspaceId || op.execution.organisationId !== e.organisationId ||
        op.execution.simulationGeneration !== e.simulationGeneration || op.invocation.invocationId !== invocationId ||
        op.invocation.executionId !== e.id || op.invocation.principalId !== e.principalId ||
        op.invocation.organisationId !== e.organisationId || op.invocation.workspaceId !== e.workspaceId ||
        op.invocation.simulationGeneration !== e.simulationGeneration || op.invocation.graph.id !== e.compositionSnapshot.graph.id ||
        op.invocation.graph.version !== e.compositionSnapshot.graph.version || op.execution.agentProfileId !== e.agentProfileId ||
        op.execution.compositionSnapshot.agentProfileVersionId !== e.compositionSnapshot.agentProfileVersionId ||
        op.execution.compositionSnapshot.graph.id !== e.compositionSnapshot.graph.id ||
        op.execution.compositionSnapshot.graph.version !== e.compositionSnapshot.graph.version) throw hidden();
    const operation = await this.d.gateway.approvalArguments(access, op.invocation, args);
    return { op, prepared: await this.operation(op, operation) };
  }
  private invocationRow(e: ExecutionRecord, invocationId: string) {
    return this.rows(e.organisationId, e.workspaceId).find(row => row.binding.executionId === e.id && row.binding.invocationId === invocationId);
  }

  /** Pre-admission assessment. A previous human decision always governs this occurrence. */
  async assess(access: ExecutionGraphAccess, invocationId: string, args: ModelJsonObject) {
    const e = this.d.execution(access), op = this.d.subject(scopeOf(e), invocationId);
    if (!op) throw hidden();
    const existing = this.invocationRow(e, invocationId);
    if (existing) {
      const proposal = await this.d.gateway.approvalArguments(access, op.invocation, args);
      if (JSON.stringify(proposal.preview) !== JSON.stringify(existing.binding.preview) ||
          JSON.stringify(proposal.citation) !== JSON.stringify(existing.binding.citation)) throw conflict();
      const status = this.status(existing);
      if (status === "approved") {
        const ref = { approvalId: existing.id, invocationId, checkpointId: op.invocation.checkpointId };
        try {
          const current = await this.resumeAuthority(e, ref);
          access.check();
          if (!current(this.d.now())) throw hidden();
        } catch (error) {
          if (error instanceof GraphExecutionError) throw error;
          throw new GraphExecutionError("AUTHORIZATION_REVOKED");
        }
      }
      return { ...existing, status };
    }
    if (op.invocation.status !== "pending") return null;
    const authority = await this.d.gateway.proposalAuthority(access, op.invocation, args);
    const time = this.d.now();
    access.check();
    if (!authority.current(time)) throw hidden();
    if (authority.decision(time).effect !== "approval-required") {
      if (op.invocation.effect !== "read-only") throw new ToolGatewayError("TOOL_POLICY_DENIED");
      return null;
    }
    return this.request(access, invocationId, args);
  }

  /** Internal reconciliation reads the immutable checkpoint/ledger pair before acquiring a new worker. */
  suspensionState(e: ExecutionRecord, ref: import("@agentcontext/domain").ApprovalSuspension) {
    const row = this.invocationRow(e, ref.invocationId), op = this.d.subject(scopeOf(e), ref.invocationId);
    if (!op || !row || row.id !== ref.approvalId || row.binding.principalId !== e.principalId ||
        row.binding.agentProfileId !== e.agentProfileId || row.binding.profileVersionId !== e.compositionSnapshot.agentProfileVersionId ||
        row.binding.graph.id !== e.compositionSnapshot.graph.id || row.binding.graph.version !== e.compositionSnapshot.graph.version ||
        row.binding.tool.id !== op.invocation.tool.id || row.binding.tool.version !== op.invocation.tool.version ||
        row.binding.generation !== e.simulationGeneration || row.binding.workspaceId !== e.workspaceId || row.binding.organisationId !== e.organisationId ||
        op.invocation.invocationId !== ref.invocationId || op.execution.id !== e.id || op.execution.simulationGeneration !== e.simulationGeneration ||
        op.invocation.checkpointId !== ref.checkpointId || row.binding.argumentHash !== op.invocation.argumentsHash) return null;
    return { status: this.status(row), expiresAt: row.expiresAt };
  }

  async pendingAuthority(e: ExecutionRecord, ref: import("@agentcontext/domain").ApprovalSuspension): Promise<"awaiting-decision" | "authority-unavailable" | "assessment-deferred"> {
    const row = this.invocationRow(e, ref.invocationId);
    if (!row || row.id !== ref.approvalId || this.status(row) !== "pending") return "authority-unavailable";
    try {
      const op = this.subject(row), prepared = await this.operation(op, row.binding);
      const reviewer = await this.independentReviewer(op, row, 32);
      if (reviewer === "deferred") return "assessment-deferred";
      const at = this.d.now();
      if (reviewer?.(at) && prepared.current(at) && this.status(row) === "pending") return "awaiting-decision";
    } catch (error) { if (!approvalAuthorityUnavailable(error)) throw error; }
    return "authority-unavailable";
  }

  async materialiseWaiting(e: ExecutionRecord, ref: import("@agentcontext/domain").ApprovalSuspension) {
    const row = this.invocationRow(e, ref.invocationId);
    if (!row || row.id !== ref.approvalId || e.status !== "waiting-human") return;
    const status = this.status(row);
    if (status !== row.status && (status === "expired" || status === "invalidated")) {
      const op = this.subject(row);
      await this.commit({ ...row, status, revision: row.revision + 1 }, actorOf(e), () =>
        op.current() && op.execution.status === "waiting-human" && this.status(row) === status);
    }
  }

  async resumeAuthority(e: ExecutionRecord, ref: import("@agentcontext/domain").ApprovalSuspension) {
    const row = this.invocationRow(e, ref.invocationId);
    if (!row || row.id !== ref.approvalId || !row.resolution || this.status(row) !== "approved") throw conflict();
    const op = this.subject(row), prepared = await this.operation(op, row.binding);
    const reviewer = await this.review(op, row, row.resolution.actorId);
    return (time: number) => prepared.epoch === row.epoch && this.status(row) === "approved" && prepared.current(time) && reviewer(time);
  }

  consumedWrite(e: ExecutionRecord, invocationId: string) {
    if (!this.d.generationCurrent() || e.simulationGeneration !== this.d.generation()) return null;
    const row = this.invocationRow(e, invocationId);
    return row?.status === "consumed" ? this.writeOperation(e, row, this.subject(row).invocation) : null;
  }

  private writeOperation(e: ExecutionRecord, row: HumanApproval, i: ApprovalSubject["invocation"]): ConsumedWriteOperation | null {
    if (!this.d.generationCurrent() || e.simulationGeneration !== this.d.generation() || row.status !== "consumed" || !row.consumption) return null;
    const b = row.binding, receipt = row.consumption.receipt;
    if (!isJiraCreate(i.tool) || i.effect !== jiraCreate.effect || b.tool.id !== i.tool.id || b.tool.version !== i.tool.version ||
        b.generation !== e.simulationGeneration || b.executionId !== e.id || b.principalId !== e.principalId ||
        b.workspaceId !== e.workspaceId || b.organisationId !== e.organisationId || !i.connectorId || !i.resource ||
        b.connectorId !== i.connectorId || b.resource?.id !== i.resource.id || b.argumentHash !== i.argumentsHash ||
        b.capability !== jiraCreate.capability || receipt.invocationId !== i.invocationId ||
        b.invocationId !== i.invocationId || !i.attempts.some(a => sameToolAttemptReceipt(a,receipt))) return null;
    return {receipt, binding: { provider: "synthetic-jira" as const, organisationId: b.organisationId, workspaceId:b.workspaceId,
      generation:b.generation, executionId:e.id, connectorId:i.connectorId, projectId:i.resource.id, invocationId:i.invocationId,
      operationKey:i.idempotencyKey, argumentHash:i.argumentsHash, tool:i.tool, approvalId:row.id, attemptId:receipt.attemptId }};
  }

  /** Correlates protected historical output with its original consumption. No receipt can be claimed here. */
  async evidence(e: ExecutionRecord, invocationId: string, attemptId: string, approvalId: string) {
    const row = this.invocationRow(e, invocationId);
    if (!row || row.id !== approvalId || row.status !== "consumed" || !row.resolution ||
        row.consumption?.receipt.attemptId !== attemptId || row.binding.principalId !== e.principalId) throw hidden();
    const op = this.subject(row);
    const requester = await this.d.gateway.approvalAuthority(e, op.invocation, row.binding.citation, undefined, false);
    const reviewer = await this.review(op, row, row.resolution.actorId);
    return (time: number) => {
      const decision = requester.decision(time);
      return requester.current(time) && reviewer(time) && decision.effect === "approval-required" && decision.epoch === row.epoch &&
        row.binding.obligations.every(ref => decision.applicable.some(p => p.id === ref.id && p.version === ref.version));
    };
  }

  private async commit(row: ApprovalMutation, actor: RequestActor, guard: () => boolean, committed?: (accepted: HumanApproval, recordEvent: () => void) => undefined) {
    if (!Number.isSafeInteger(row.revision)) throw conflict();
    const b = row.binding, governing = b.obligations[0]!;
    const reasonCode = { pending: "POLICY_REQUIRED", approved: row.resolution?.reason, denied: row.resolution?.reason,
      expired: "APPROVAL_EXPIRED", invalidated: "APPROVAL_INVALIDATED", consumed: "EXACT_INVOCATION" }[row.status];
    if (!reasonCode) throw conflict();
    const event = this.d.audit.createEvent({ ...actor, actorId: actor.principalId, workspaceId: b.workspaceId, resourceType: "approval", resourceId: row.id,
      action: `approval:${row.status}`, outcome: "success", metadata: { requesterId: b.principalId, approvalRevision: row.revision,
        correlationId: b.executionId, invocationId: b.invocationId, toolId: b.tool.id, toolVersion: b.tool.version, policyEpoch: row.epoch,
        policyId: governing.id, policyRevision: governing.version, reasonCode: reasonCode.toUpperCase().replaceAll("-","_"),
        ...(row.consumption && { attemptId: row.consumption.receipt.attemptId }) } });
    return this.d.repo.commit(row, row.revision - 1, event, guard, (accepted, at) => {
      const recordEvent = () => safeTraceObserver(this.d.onCommitted, () => this.d.traceLost?.(accepted.binding))(accepted, at, event.id);
      if (committed) return committed(accepted, recordEvent);
      recordEvent();
      return undefined;
    });
  }

  async request(access: ExecutionGraphAccess, invocationId: string, args: ModelJsonObject) {
    const { op, prepared } = await this.worker(access, invocationId, args);
    if (op.invocation.status !== "pending") throw conflict();
    const { binding, epoch, minimumRole, expiresAt } = prepared, e = op.execution;
    const existing = () => this.invocationRow(e, invocationId);
    const reviewer = await this.independentReviewer(op, prepared);
    if (!reviewer || reviewer === "deferred") throw hidden();
    const current = () => { access.check(); const t = this.d.now(); return prepared.current(t) && reviewer(t); };
    const reuse = (r: HumanApproval) => {
      if (!current() || this.status(r) !== "pending" || r.epoch !== epoch || JSON.stringify(r.binding) !== JSON.stringify(binding)) throw conflict();
      return r;
    };
    const prior = existing();
    if (prior) return reuse(prior);
    const row: HumanApproval = { id: "g" + binding.generation + "-" + this.d.ids.next("approval"), binding, epoch, minimumRole, expiresAt,
      revision: 1, createdAt: new Date(this.d.now()).toISOString(), status: "pending", resolution: null, consumption: null };
    if (!await this.commit(row, actorOf(e), current)) {
      const winner = existing();
      if (winner) return reuse(winner);
      throw conflict();
    }
    return row;
  }

  private async workspace(actor: RequestActor, ws: string, session: () => boolean) {
    if (!session()) throw new AuthenticationError();
    if (!this.d.generationCurrent()) throw hidden();
    const scope = await this.d.workspaces.findById(ws);
    if (scope?.type !== "agent" || scope.organisationId !== actor.organisationId || scope.status !== "active") throw hidden();
    const generation = this.d.generation();
    const proof = await this.d.iam.requireForWrite({ ...actor, workspaceId: ws, action: "workspace:read" });
    return () => session() && this.d.generationCurrent() && generation === this.d.generation() && this.d.current(proof, this.d.now());
  }
  private async visible(actor: RequestActor, row: HumanApproval) {
    try {
      const { preview, tool } = row.binding;
      if (preview.operation === "jira-create-issue@1" && !eligibleToolPayload(tool, preview.parameters)) throw hidden();
      const op = this.subject(row);
      const authority = await this.requester(op, row.binding.citation);
      const isReviewer = actor.principalId !== row.binding.principalId;
      const review = isReviewer && await this.review(op, row, actor.principalId);
      return (time: number) => authority.current(time) && (!review || (review(time) &&
        this.d.policies.epoch(row.binding.organisationId, row.binding.workspaceId) === row.epoch));
    } catch { throw hidden(); }
  }
  /** Historical links use the original approval even when its trace events have aged out. */
  async traceVisibility(e: ExecutionRecord, invocationId: string) {
    const row = this.invocationRow(e, invocationId);
    if (!row) return () => this.invocationRow(e, invocationId) === undefined;
    const visible = await this.visible(actorOf(e), row);
    const status = this.status(row);
    const reviewer = row.resolution?.decision === "approved" && await this.review(this.subject(row), row, row.resolution.actorId);
    return (time: number) => visible(time) && this.status(row) === status &&
      this.invocationRow(e, invocationId)?.revision === row.revision && (!reviewer || (reviewer(time) &&
        this.d.policies.epoch(e.organisationId, e.workspaceId) === row.epoch));
  }

  private summary(row: HumanApproval) {
    return { id: row.id, revision: row.revision, status: this.status(row), createdAt: row.createdAt, expiresAt: row.expiresAt };
  }
  async list(actor: RequestActor, ws: string, session: () => boolean) {
    const workspace = await this.workspace(actor, ws, session), data = [], checks: (() => boolean)[] = [];
    for (const row of this.rows(actor.organisationId, ws)) {
      try {
        const guard = await this.visible(actor, row), summary = this.summary(row);
        if (!guard(this.d.now())) continue;
        data.push(summary);
        checks.push(() => guard(this.d.now()) && this.status(row) === summary.status && this.row(actor, ws, row.id).revision === row.revision);
      } catch { /* Hidden rows contribute no metadata to this response. */ }
    }
    const current = () => workspace() && checks.every(check => check());
    if (!current()) throw conflict();
    return { data, observedAt: new Date(this.d.now()).toISOString(), current };
  }
  private row(actor: RequestActor, ws: string, id: string) {
    const row = this.rows(actor.organisationId, ws).find(r => r.id === id);
    if (!row) throw hidden();
    return row;
  }
  async detail(actor: RequestActor, ws: string, id: string, session: () => boolean) {
    const workspace = await this.workspace(actor, ws, session), row = this.row(actor, ws, id);
    const guard = await this.visible(actor, row), summary = this.summary(row);
    const current = () => workspace() && guard(this.d.now()) && this.status(row) === summary.status && this.row(actor, ws, id).revision === row.revision;
    if (!current()) throw hidden();
    const b = row.binding;
    const workspaces = [...new Set(b.knowledgeScopes.map(s => s.workspaceId))].sort();
    const target = b.resource && b.capability ? { kind: "connector" as const, capability: b.capability, resource: b.resource } :
      { kind: "knowledge" as const, workspaceCount: workspaces.length, workspaces, citation: b.citation };
    const relationship = actor.principalId === b.principalId ? "requester" as const : "eligible-reviewer" as const;
    return { data: { ...summary, executionId: b.executionId, tool: b.tool, preview: b.preview,
      requestDescription: approvalDescriptions[b.preview.operation], relationship, target, minimumRole: row.minimumRole,
      resolution: row.resolution && { at: row.resolution.at, reason: row.resolution.reason, decision: row.resolution.decision } }, current };
  }

  async resolve(actor: RequestActor, ws: string, id: string, raw: Resolution, session: () => boolean) {
    const workspace = await this.workspace(actor, ws, session), row = this.row(actor, ws, id), op = this.subject(row);
    const input = this.d.resolution(raw);
    let reviewer;
    try { reviewer = await this.review(op, row, actor.principalId); } catch { throw hidden(); }
    const equivalent = (r: HumanApproval) => r.resolution?.actorId === actor.principalId && r.resolution.decision === input.decision &&
      r.resolution.reason === input.reason && r.resolution.expectedRevision === input.expectedRevision;
    if (equivalent(row)) return this.detail(actor, ws, id, session);
    if (row.revision !== input.expectedRevision || this.status(row) !== "pending") throw conflict();
    const prepared = await this.operation(op, row.binding).catch(() => { throw conflict(); });
    if (prepared.epoch !== row.epoch || JSON.stringify(prepared.binding) !== JSON.stringify(row.binding)) throw conflict();
    const next = { ...row, status: input.decision, revision: row.revision + 1,
      resolution: { ...input, actorId: actor.principalId } };
    if (!await this.commit(next, actor, () => {
      const time = this.d.now();
      return workspace() && reviewer(time) && prepared.current(time) && this.status(row) === "pending";
    })) {
      if (!session()) throw new AuthenticationError();
      if (!equivalent(this.row(actor, ws, id))) throw conflict();
    }
    return this.detail(actor, ws, id, session);
  }

  /** A trusted worker may persist a derived terminal assessment. Reads also enforce it before materialisation. */
  async refresh(access: ExecutionGraphAccess, id: string) {
    const e = this.d.execution(access), actor = actorOf(e), row = this.row(actor, e.workspaceId, id);
    if (row.binding.executionId !== e.id || row.binding.principalId !== e.principalId) throw hidden();
    const status = this.status(row);
    if (status === row.status) return row;
    const next = { ...row, status, revision: row.revision + 1 };
    if (!await this.commit(next, actor, () => {
      access.check();
      return this.status(row) === status;
    })) throw conflict();
    return next;
  }

  async consume(access: ExecutionGraphAccess, id: string, raw: ToolAttemptReceipt, args: ModelJsonObject, atCommit?: () => undefined) {
    const receipt = this.d.receipt(raw);
    const { op, prepared } = await this.worker(access, receipt.invocationId, args);
    const e = op.execution, actor = actorOf(e), row = this.row(actor, e.workspaceId, id);
    const admission = () => access.checkAdmission(receipt, op.invocation.idempotencyKey, op.invocation.tool, op.invocation.resource, op.invocation.argumentsHash);
    admission();
    if (row.epoch !== prepared.epoch || JSON.stringify(row.binding) !== JSON.stringify(prepared.binding) || !row.resolution) throw conflict();
    const reviewer = await this.review(op, row, row.resolution.actorId);
    const sameReceipt = (r: HumanApproval) => r.status === "consumed" && r.consumption?.receipt.attemptId === receipt.attemptId &&
      r.consumption.receipt.fence.fencingToken === receipt.fence.fencingToken;
    const historical = (winner: HumanApproval) => {
      admission();
      const time = this.d.now();
      if (!prepared.current(time) || !reviewer(time)) throw conflict();
      safeTraceObserver(this.d.onConsumptionReplay, () => this.d.traceLost?.(winner.binding))(e, winner, receipt);
      return { kind: "historical" as const, witness: "not-repeated" as const, consumption: winner.consumption! };
    };
    if (sameReceipt(row)) return historical(row);
    if (this.status(row) !== "approved") throw conflict();
    let installed: HumanApproval | undefined;
    let witness: ApprovalWitnessState = atCommit ? "not-entered" : "not-requested";
    try {
      const accepted = await this.commit({ ...row, status: "consumed", revision: row.revision + 1, consumption: { receipt } }, actor, () => {
        admission();
        const time = this.d.now();
        return prepared.current(time) && reviewer(time) && this.status(row) === "approved";
      }, (record, recordEvent) => {
        installed = record;
        const operation = this.writeOperation(e, record, op.invocation);
        if (operation) this.d.onWriteConsumed?.(operation);
        recordEvent();
        if (atCommit) {
          admission();
          const issueTime = this.d.now();
          if (issueTime >= Date.parse(row.expiresAt) || !prepared.current(issueTime) || !reviewer(issueTime)) throw conflict();
          witness = "entered";
          if (atCommit() !== undefined) throw new TypeError("Approval witness must complete synchronously");
          witness = "completed";
        }
        return undefined;
      });
      if (accepted) return { kind: "recorded" as const, witness: atCommit ? "completed" as const : "not-requested" as const, consumption: accepted.consumption! };
    } catch (cause) {
      if (installed) throw new ApprovalConsumptionCommittedError(id, installed.revision, installed.consumption!, witness, cause);
      throw cause;
    }
    const winner = this.row(actor, e.workspaceId, id);
    if (sameReceipt(winner)) return historical(winner);
    throw conflict();
  }
}
