import type { ExecutionLease } from "@agentcontext/domain/execution";
import type { Clock, ModelScheduler } from "@agentcontext/ports";
import type { ExecutionLeaseRepository } from "@agentcontext/ports/execution";

export function monitorLease(initial: ExecutionLease, durationMs: number, deps: {
  repository: ExecutionLeaseRepository;
  clock: Clock;
  scheduler: ModelScheduler;
  onLoss: () => void;
}): () => void {
  let stopped = false;
  let cancelRenewal: (() => void) | undefined;
  let cancelExpiry: (() => void) | undefined;

  function stop(): void {
    stopped = true;
    cancelExpiry?.();
    cancelRenewal?.();
  }

  function lose(): void {
    if (stopped) return;
    stop();
    deps.onLoss();
  }

  function schedule(lease: ExecutionLease): void {
    const remaining = Date.parse(lease.expiresAt) - deps.clock.now().getTime();
    if (!Number.isFinite(remaining) || remaining <= 0) {
      lose();
      return;
    }
    cancelExpiry = deps.scheduler.schedule(remaining, lose);
    const interval = Math.max(1, Math.floor(durationMs / 2));
    if (remaining <= 1) return;
    cancelRenewal = deps.scheduler.schedule(Math.min(interval, remaining - 1), () => {
      void deps.repository.renewLease(lease, durationMs).then((renewed) => {
        if (stopped) return;
        if (!renewed) lose();
        else {
          cancelExpiry?.();
          schedule(renewed);
        }
      }).catch(lose);
    });
  }

  schedule(initial);
  return stop;
}
