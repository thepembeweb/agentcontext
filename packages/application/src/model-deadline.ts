import type { Clock, ModelScheduler } from "@agentcontext/ports";

export class ModelInterrupted extends Error {
  constructor(readonly code: "timeout" | "cancelled") {
    super(code);
  }
}

export class ModelDeadline {
  private readonly controller = new AbortController();
  private readonly interrupted: Promise<ModelInterrupted>;
  private readonly stopTimer: () => void;
  private readonly cancelFromCaller: () => void;
  private readonly stop: (code: ModelInterrupted["code"]) => void;
  private interruption?: ModelInterrupted;

  constructor(
    private readonly clock: Clock, private readonly scheduler: ModelScheduler,
    private readonly expiresAt: number, private readonly callerSignal: AbortSignal | undefined
  ) {
    let notify: (value: ModelInterrupted) => void = () => undefined;
    this.interrupted = new Promise((resolve) => { notify = resolve; });
    this.stop = (code) => {
      if (this.interruption) return;
      this.interruption = new ModelInterrupted(code);
      notify(this.interruption);
      this.controller.abort();
    };
    this.cancelFromCaller = () => this.stop(this.remainingMs() <= 0 ? "timeout" : "cancelled");
    this.stopTimer = scheduler.schedule(Math.max(0, this.remainingMs()), () => this.stop("timeout"));
    callerSignal?.addEventListener("abort", this.cancelFromCaller, { once: true });
    if (callerSignal?.aborted) this.cancelFromCaller();
  }

  get signal(): AbortSignal { return this.controller.signal; }
  remainingMs(): number { return this.expiresAt - this.clock.now().getTime(); }

  check(issueCeilingMs = Infinity): number {
    const remaining = Math.min(this.remainingMs(), issueCeilingMs);
    if (!(remaining > 0)) this.stop("timeout");
    if (this.interruption) throw this.interruption;
    return remaining;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    this.check();
    try {
      const value = await Promise.race([
        work(), this.interrupted.then((error) => { throw error; })
      ]);
      this.check();
      return value;
    } catch (error) {
      this.check();
      throw error;
    }
  }

  async wait(delayMs: number): Promise<void> {
    let cancel = () => {};
    try {
      await this.run(() => new Promise<void>((resolve) => { cancel = this.scheduler.schedule(delayMs, resolve); }));
    } finally {
      cancel();
    }
  }

  dispose(): void {
    this.stopTimer();
    this.callerSignal?.removeEventListener("abort", this.cancelFromCaller);
  }
}
