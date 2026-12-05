import { interruptible } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";
import { fail } from "./errors";
import type { TransactionBudget } from "./transaction";

export const verificationWindowMS = 60_000;

/** One wall-clock timer and one durable clock deadline for the entire invocation. */
export class AwsVerificationBudget implements TransactionBudget {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  readonly expiresAt: number;
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly cancel = () => this.controller.abort(new DOMException("cancelled", "AbortError"));
  private confirmationCommitDispatched = false;

  constructor(private readonly clock: Clock, durationMS: number, private readonly cancellation?: AbortSignal) {
    this.expiresAt = clock.now().getTime() + durationMS;
    this.timer = setTimeout(() => this.controller.abort(new DOMException("timeout", "TimeoutError")), durationMS);
    this.timer.unref();
    if (cancellation?.aborted) this.cancel();
    else cancellation?.addEventListener("abort", this.cancel, { once: true });
  }

  remainingMS() {
    const ms = this.expiresAt - this.clock.now().getTime();
    if (!(ms > 0) && !this.signal.aborted) this.controller.abort(new DOMException("timeout", "TimeoutError"));
    return this.signal.aborted ? 0 : ms;
  }

  check() {
    if (this.remainingMS() <= 0) fail(this.signal.reason?.name === "AbortError" ? "conflict" : "timeout");
  }

  onCommitDispatch(operation: string) {
    if (operation === "aws-verification-confirmation") this.confirmationCommitDispatched = true;
  }

  get confirmationMayHaveCommitted() {
    return this.confirmationCommitDispatched;
  }

  async wait<T>(start: () => Promise<T>): Promise<T> {
    this.check();
    try { return await interruptible(start(), this.signal); }
    finally { this.check(); }
  }

  close() {
    clearTimeout(this.timer);
    this.cancellation?.removeEventListener("abort", this.cancel);
  }
}
