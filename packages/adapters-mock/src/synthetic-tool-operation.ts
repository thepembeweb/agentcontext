import type { ToolAttemptOutcome, ToolAttemptReceipt } from "@agentcontext/domain/execution";

/** An in-memory counter for tests that model whether a synthetic effect was issued. */
export class SyntheticToolOperation {
  private readonly calls: string[] = [];
  private applied = 0;

  invoke(receipt: ToolAttemptReceipt, outcome: ToolAttemptOutcome): ToolAttemptOutcome {
    this.calls.push(receipt.attemptId);
    if (outcome.effect === "completed" || outcome.effect === "completed-failure") this.applied += 1;
    return structuredClone(outcome);
  }

  invocations(): readonly string[] { return [...this.calls]; }
  appliedEffects(): number { return this.applied; }
}
