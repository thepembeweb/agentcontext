import { maxWorkspaceApprovals, type ConsumedWriteOperation, type WriteOperationBinding } from "@agentcontext/domain";
import { sameToolAttemptReceipt, type ToolInvocationRecord } from "@agentcontext/domain/execution";
import type { ModelScheduler } from "@agentcontext/ports";

const retryDelays = [25, 50, 100, 200] as const;
type StopReason = "WRITE_OBSERVATION_EXHAUSTED" | "WRITE_OBSERVATION_SCHEDULER_FAILED" | "WRITE_OBSERVATION_CAPACITY";
type Job = { original: ConsumedWriteOperation; started: boolean; cancel?: () => void };

/** One generation owns its consumed operations and read-only timers independently of the worker pump. */
export class WriteReconciler {
  private readonly jobs = new Map<string, Job>();
  private readonly active = new Set<Promise<void>>();
  private stopped = false;

  constructor(private readonly scheduler: ModelScheduler, private readonly generationCurrent: () => boolean,
    private readonly observe: (original: ConsumedWriteOperation, active: () => boolean) => Promise<boolean>,
    private readonly diagnostic: (binding: WriteOperationBinding, reason: StopReason) => void) {}

  track(original: ConsumedWriteOperation) {
    const b = original.binding;
    if (this.stopped || !this.generationCurrent() || this.jobs.has(b.invocationId)) return;
    if (this.jobs.size >= maxWorkspaceApprovals) {
      this.diagnostic(b, "WRITE_OBSERVATION_CAPACITY");
      return;
    }
    this.jobs.set(b.invocationId, { original, started: false });
  }

  outcome(record: ToolInvocationRecord) {
    const job = this.jobs.get(record.invocationId);
    const attempt = record.attempts.at(-1);
    if (!job || !attempt || !sameToolAttemptReceipt(attempt, job.original.receipt)) return;
    if (record.status !== "outcome-unknown") {
      this.finish(job);
    } else if (!job.started) {
      job.started = true;
      this.schedule(job, 0);
    }
  }

  private finish(job: Job) {
    this.jobs.delete(job.original.binding.invocationId);
    try { job.cancel?.(); }
    catch { this.diagnostic(job.original.binding, "WRITE_OBSERVATION_SCHEDULER_FAILED"); }
  }

  private schedule(job: Job, retry: number) {
    const { binding } = job.original;
    const current = () => !this.stopped && this.generationCurrent() && this.jobs.get(binding.invocationId) === job;
    if (!current()) return;
    const delay = retryDelays[retry];
    if (delay === undefined) {
      this.finish(job);
      this.diagnostic(binding, "WRITE_OBSERVATION_EXHAUSTED");
      return;
    }
    try {
      job.cancel = this.scheduler.schedule(delay, () => {
        delete job.cancel;
        if (!current()) return;
        const work = this.run(job, retry, current);
        this.active.add(work);
        void work.finally(() => this.active.delete(work)).catch(() => {});
      });
    } catch {
      this.finish(job);
      this.diagnostic(binding, "WRITE_OBSERVATION_SCHEDULER_FAILED");
    }
  }

  private async run(job: Job, retry: number, current: () => boolean) {
    const resolved = await this.observe(job.original, current).catch(() => false);
    if (!current()) return;
    if (resolved) this.finish(job);
    else this.schedule(job, retry + 1);
  }

  async stop() {
    this.stopped = true;
    for (const job of this.jobs.values()) this.finish(job);
    await Promise.allSettled(this.active);
  }
}
