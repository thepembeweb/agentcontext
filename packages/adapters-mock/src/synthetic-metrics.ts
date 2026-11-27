import type { ReadToolAdapter, ToolAdapterRequest } from "@agentcontext/ports/execution";
import { syntheticCheckoutResource } from "./aws-provider";

/** Offline provider fixture. The composition root gives it only to the protected gateway. */
export class SyntheticMetricsAdapter implements ReadToolAdapter {
  readonly id = "synthetic-checkout-metrics";
  readonly capability = "cloudwatch:metrics";
  dispatchCount = 0;
  async prepare(request: ToolAdapterRequest): ReturnType<ReadToolAdapter["prepare"]> {
    if (request.capability !== this.capability || request.resource.id !== syntheticCheckoutResource.id ||
        request.resource.region !== syntheticCheckoutResource.region) throw new Error("Unsupported synthetic metrics scope");
    return async () => {
      this.dispatchCount++;
      return { synthetic: true, p95Ms: 620, minutes: request.arguments.minutes };
    };
  }
}
