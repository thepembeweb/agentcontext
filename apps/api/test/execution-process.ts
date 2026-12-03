import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { createOpenAIGateway,modelId } from "@agentcontext/adapters-openai";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { openDurableExecution } from "../src/durable-execution";

const [database,org,ws,user,session,id,millis,point] = process.argv.slice(2);
if (!database || !org || !ws || !user || !session || !id || !millis) throw new Error("Missing test configuration");
const runtime = await MongoInfrastructure.open(testSettings(database));
let nowMs = Number(millis);
const clock = { now: () => new Date(nowMs) };
const ids = { next: (p: string) => p+"-"+randomUUID() };
async function stop(at: string) {
  if ((point === "cancellable-provider" || point === "historical-provider") && at === "after-provider-entry") {
    const release = once(process,"message");
    process.send?.({ point });
    const [message] = await release;
    if (Number.isSafeInteger(message.advanceMs)) nowMs += message.advanceMs;
    return;
  }
  if (point !== at) return;
  process.send?.({ point });
  await new Promise<never>(() => {});
}
try {
  const model = createOpenAIGateway({ credential: () => "synthetic-only",clock,schemas: { resolve: () => null },
    tools: { findTool: async () => null },scheduler: { schedule(ms,callback) { const timer = setTimeout(callback,ms); return () => clearTimeout(timer); } },
    fetch: async () => {
      await runtime.db.collection("fixture_model_entries").insertOne({ executionId: id });
      await stop("after-provider-entry");
      return Response.json({ object: "response",status: "completed",model: modelId,usage: { input_tokens: 40,output_tokens: 8,total_tokens: 48,
        input_tokens_details: { cached_tokens: 10 },output_tokens_details: { reasoning_tokens: 2 } },
        output: [{ type: "message", role: "assistant",status: "completed",content: [{ type: "output_text",text: "Controlled execution complete." }] }] });
    } });
  const ceilings = { maxSteps: 30,maxDurationMs: 60000,maxToolInvocations: 2,maxRetries: 3,maxTotalTokens: 600000,maxCostUsdMicros: 1000000 };
  const host = await openDurableExecution(runtime,{ organisationId: org,workspaceId: ws,principalId: user,sessionId: session },1,{
    clock,ids,ceilings,model,modelId,providerId: "openai",modelCallCeiling: { maxTotalTokens: 300000,maxCostUsdMicros: 100000 },barrier: stop });
  const repeated = await host.admit({ agentProfileId: "agent",idempotencyKey: "once" });
  if (repeated.id !== id) throw Error("Process restart duplicated the original admission");
  const result = await host.run(id,ids.next("worker"),1000,new AbortController().signal).catch((error: unknown) => {
    if (point !== "historical-provider") throw error;
    return { denied: error instanceof Error ? error.message : "unknown" };
  });
  process.send?.({ result });
} finally { await runtime.close(); process.disconnect?.(); }
