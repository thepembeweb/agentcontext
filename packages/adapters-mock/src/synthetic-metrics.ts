import type { ReadToolAdapter, ToolAdapterRequest } from "@agentcontext/ports/execution";

/** Offline provider fixture. The composition root gives it only to the protected gateway. */
export class SyntheticMetricsAdapter implements ReadToolAdapter {
  readonly id = "synthetic-checkout-metrics";
  readonly capability = "cloudwatch:metrics";
  dispatchCount = 0;
  async prepare(request: ToolAdapterRequest): ReturnType<ReadToolAdapter["prepare"]> {
    return async () => {
      this.dispatchCount++;
      return { synthetic: true, p95Ms: 620, minutes: request.arguments.minutes };
    };
  }
}
