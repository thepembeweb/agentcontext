import { randomUUID } from "node:crypto";
import type { DurableExecutionDependencies } from "./durable-execution";

export function composeExecution(): DurableExecutionDependencies {
  if (process.env.AGENTCONTEXT_PILOT !== "true") throw new Error("Pilot composition is disabled");
  return {
    clock: { now: () => new Date() },
    ids: { next: prefix => `${prefix}-${randomUUID()}` },
    providerId: "pilot-disabled", modelId: "pilot-disabled",
    model: { async invoke() { throw new Error("Model and connector dispatch are disabled"); } },
    ceilings: { maxSteps: 1, maxDurationMs: 20000, maxToolInvocations: 0, maxRetries: 0, maxTotalTokens: 0, maxCostUsdMicros: 0 }
  };
}
