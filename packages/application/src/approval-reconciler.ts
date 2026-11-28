import type { AuditService } from "./audit";
import { executionFailure, recordExecutionTransition } from "./execution-worker";
import type { HumanApprovals } from "./human-approvals";
import type { ApprovalStatus, ApprovalSuspension } from "@agentcontext/domain";
import type { ExecutionRecord, ExecutionTerminalOutcome } from "@agentcontext/domain/execution";
import type { Clock } from "@agentcontext/ports";
import type { ExecutionMutationResult, ExecutionQueue } from "@agentcontext/ports/execution";

interface SuspensionRepository {
  findById(id: string): Promise<ExecutionRecord | null>;
  waitingApprovals(): { execution: ExecutionRecord; ref: ApprovalSuspension }[];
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

  private async reconcile(): Promise<number | null> {
    if (!this.current()) return null;
    let next: number | null = null;
    for (const { execution, ref } of this.repo.waitingApprovals()) {
      const state = this.approvals.suspensionState(execution, ref);
      if (!state) {
        const rejected = this.repo.resolveSuspension(execution, ref, null, () => false, executionFailure("APPROVAL_INVALIDATED"));
        if (rejected.status === "updated") await recordExecutionTransition(this.audit, rejected.execution);
        continue;
      }
      next = Math.min(next ?? 1000, 1000);
      if (state.status === "pending") {
        next = Math.min(next, Math.max(1, Date.parse(state.expiresAt) - this.clock.now().getTime()));
        continue;
      }
      let current = (_time: number) => false;
      if (state.status === "approved") {
        try { current = await this.approvals.resumeAuthority(execution, ref); } catch { /* Fail closed at the waiting revision. */ }
      } else await this.approvals.materialiseWaiting(execution, ref);
      const code = state.status === "approved" ? "AUTHORIZATION_REVOKED" : state.status === "expired" ? "APPROVAL_EXPIRED" :
        state.status === "denied" ? "APPROVAL_DENIED" : "APPROVAL_INVALIDATED";
      const eligible = state.status === "approved" && current(this.clock.now().getTime());
      const result = this.repo.resolveSuspension(execution, ref, state.status, current, eligible ? undefined : executionFailure(code));
      if (result.status === "updated") {
        if (result.execution.status === "queued") this.unpublished.set(execution.id, execution.simulationGeneration);
        await recordExecutionTransition(this.audit, result.execution);
      }
    }
    for (const [executionId, simulationGeneration] of [...this.unpublished].slice(0, 32)) {
      if (!this.current()) return null;
      try {
        if ((await this.repo.findById(executionId))?.status === "queued") await this.queue.enqueue({ executionId, simulationGeneration });
        this.unpublished.delete(executionId);
      } catch { return 50; }
    }
    return this.unpublished.size ? 50 : next;
  }
}
