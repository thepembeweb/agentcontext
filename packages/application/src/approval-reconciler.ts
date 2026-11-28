import type { AuditService } from "./audit";
import { executionFailure, recordExecutionTransition } from "./execution-worker";
import { approvalAuthorityUnavailable, type HumanApprovals } from "./human-approvals";
import type { ApprovalStatus, ApprovalSuspension } from "@agentcontext/domain";
import type { ExecutionRecord, ExecutionTerminalOutcome } from "@agentcontext/domain/execution";
import type { Clock } from "@agentcontext/ports";
import type { ExecutionMutationResult, ExecutionQueue } from "@agentcontext/ports/execution";

interface SuspensionRepository {
  findById(id: string): Promise<ExecutionRecord | null>;
  hasWaitingApprovals(): boolean;
  waitingApprovals(): { execution: ExecutionRecord; ref: ApprovalSuspension }[];
  inspectSuspension(execution: ExecutionRecord, ref: ApprovalSuspension): { status: ApprovalStatus; expiresAt: string } | null;
  resolveSuspension(execution: ExecutionRecord, ref: ApprovalSuspension, status: ApprovalStatus | null, authorise: (time: number) => boolean,
    failure?: Extract<ExecutionTerminalOutcome, { status: "failed" }>): ExecutionMutationResult;
}

/** One process-local reconciler per generation. Human decisions survive lost HTTP or queue acknowledgement. */
export class ApprovalReconciler {
  private readonly unpublished = new Map<string, number>();
  constructor(private readonly repo: SuspensionRepository, private readonly queue: ExecutionQueue,
    private readonly approvals: HumanApprovals, private readonly clock: Clock, private readonly current: () => boolean,
    private readonly audit: AuditService) {}

  private active?: Promise<number | null>;
  tick(): Promise<number | null> {
    return this.active ??= this.reconcile().finally(() => { delete this.active; });
  }

  private async assess(execution: ExecutionRecord, ref: ApprovalSuspension): Promise<number> {
    const state = this.repo.inspectSuspension(execution, ref);
    let current = (_time: number) => false;
    let failure: Extract<ExecutionTerminalOutcome, { status: "failed" }> | undefined;
    if (!state) failure = executionFailure("INCOMPATIBLE_CHECKPOINT");
    else if (state.status === "pending") {
      const authority = await this.approvals.pendingAuthority(execution, ref);
      const interval = authority === "authority-unavailable" ? 2000 : 1000;
      return Math.max(1, Math.min(interval, Date.parse(state.expiresAt) - this.clock.now().getTime()));
    } else if (state.status === "approved") {
      try { current = await this.approvals.resumeAuthority(execution, ref); }
      catch (error) { if (!approvalAuthorityUnavailable(error)) throw error; }
      if (!current(this.clock.now().getTime())) failure = executionFailure("AUTHORIZATION_REVOKED");
    } else {
      await this.approvals.materialiseWaiting(execution, ref);
      failure = executionFailure(state.status === "expired" ? "APPROVAL_EXPIRED" :
        state.status === "denied" ? "APPROVAL_DENIED" : "APPROVAL_INVALIDATED");
    }
    const result = this.repo.resolveSuspension(execution, ref, state?.status ?? null, current, failure);
    if (result.status === "updated") {
      if (result.execution.status === "queued") this.unpublished.set(execution.id, execution.simulationGeneration);
      await recordExecutionTransition(this.audit, result.execution);
    }
    return 1000;
  }

  private async reconcile(): Promise<number | null> {
    if (!this.current()) return null;
    let next: number | null = null;
    try {
      for (const { execution, ref } of this.repo.waitingApprovals()) {
        let delay = 1000;
        try { delay = await this.assess(execution, ref); }
        catch { /* An unreadable dependency or failed audit is retryable. Continue the batch. */ }
        next = Math.min(next ?? delay, delay);
      }
      if (next === null && this.repo.hasWaitingApprovals()) next = 1000;
    } catch { next = 1000; } // A failed listing must still allow publication and ordinary queue work.
    const pending = this.unpublished.entries();
    const count = Math.min(32, this.unpublished.size);
    for (let index = 0; index < count; index++) {
      const [executionId, simulationGeneration] = pending.next().value!;
      if (!this.current()) return null;
      try {
        const execution = await this.repo.findById(executionId);
        if (execution?.status === "queued" && execution.simulationGeneration === simulationGeneration) {
          await this.queue.enqueue({ executionId, simulationGeneration });
        }
        this.unpublished.delete(executionId);
      } catch {
        this.unpublished.delete(executionId);
        this.unpublished.set(executionId, simulationGeneration);
      }
    }
    return this.unpublished.size ? Math.min(next ?? 250, 250) : next;
  }
}
