import { randomUUID } from "node:crypto";
import type { MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { createOpenAIGateway,modelId } from "@agentcontext/adapters-openai";
import type { DurableExecutionDependencies } from "../src/durable-execution";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { timestamp } from "../../../packages/adapters-mongodb/test/fixtures";

// Explicit local-only transport for the queue integration host. Entry counts survive process death.
export function composeExecution(runtime: MongoInfrastructure,advanceMs = 0,barrier?: (point: string) => Promise<void>): DurableExecutionDependencies {
  testSettings(runtime.db.databaseName);
  const clock = { now: () => new Date(Date.parse(timestamp)+advanceMs) };
  const model = createOpenAIGateway({ clock,credential: () => "local-only",tools: { findTool: async () => null },schemas: { resolve: () => null },
    scheduler: { schedule(ms,cb) { const timer = setTimeout(cb,ms); return () => clearTimeout(timer); } },
    fetch: async () => {
      await runtime.db.collection("fixture_model_entries").insertOne({ at: clock.now() });
      await barrier?.("after-provider-entry");
      return Response.json({ object: "response",status: "completed",model: modelId,usage: { input_tokens: 40,output_tokens: 8,total_tokens: 48,
        input_tokens_details: { cached_tokens: 10 },output_tokens_details: { reasoning_tokens: 2 } },
        output: [{ type: "message",role: "assistant",status: "completed",content: [{ type: "output_text",text: "Queue execution complete." }] }] });
    } });
  return { clock,ids: { next: p => p+"-"+randomUUID() },model,providerId: "openai",modelId,
    modelCallCeiling: { maxTotalTokens: 300000,maxCostUsdMicros: 100000 },
    ceilings: { maxSteps: 30,maxDurationMs: 60000,maxToolInvocations: 2,maxRetries: 3,maxTotalTokens: 600000,maxCostUsdMicros: 1000000 },
    ...(barrier && { barrier }) };
}
