import { expect, it, vi } from "vitest";
import { capabilities, createOpenAIGateway, modelId } from "@agentcontext/adapters-openai";
import { modelFixtureSchemas } from "@agentcontext/demo-runtime/model-gateway";
import { fixture, investigator } from "./graph-test-fixture";
import { trajectory } from "./trace-test-fixture";

it.each([true, false])("runs the OpenAI boundary with synthetic tools and a sufficient grant=%s", async sufficient => {
  const ceiling = { maxTotalTokens: 274000, maxCostUsdMicros: 60000 };
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init): Promise<Response> => {
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe(modelId);
    const output = fetch.mock.calls.length === 1
      ? [{ type: "function_call", name: body.tools[0].name, call_id: "call_graph", arguments: '{"functionName":"checkout","minutes":15}' }]
      : [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: '{"summary":"Synthetic latency","p95Ms":25}' }] }];
    return Response.json({ object: "response", model: modelId, status: "completed", output,
      usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60, input_tokens_details: { cached_tokens: 0 } } });
  });
  const f = await fixture({ limits: ceiling, modelCallCeiling: sufficient ? ceiling : { ...ceiling, maxTotalTokens: 4000 },
    modelGateway: (tools, clock, scheduler) => createOpenAIGateway({ fetch, credential: () => "fixture-credential",
      schemas: modelFixtureSchemas, tools, clock, scheduler }),
    async configure(state) {
      const repo = state.compositionRepository;
      const original = repo.findModelCapabilities.bind(repo);
      vi.spyOn(repo, "findModelCapabilities").mockImplementation(async (p, m) => capabilities(p, m) ?? original(p, m));
      const prior = await repo.findProfileVersion(investigator, investigator + "-v1");
      if (!prior) throw new Error("Missing synthetic investigator");
      expect(await repo.appendVersion({ ...prior, version: 2, id: investigator + "-v2",
        executionLimits: { ...prior.executionLimits, ...ceiling },
        modelConfiguration: { ...prior.modelConfiguration, providerId: "openai", modelId, providerConfigurationVersion: 1 } }, prior.id)).toBe("updated");
    } });
  await f.process();
  if (!sufficient) {
    expect(fetch).not.toHaveBeenCalled();
    expect((await f.inspect())?.status).toBe("failed");
    return;
  }
  expect(await f.inspect()).toMatchObject({ status: "succeeded", budget: { tokens: { consumed: 120 }, costUsdMicros: { consumed: 46 } } });
  expect(f.requests.map(r => r.modelCallId)).toEqual(["turn-1", "turn-2"]);
  expect(f.requests[1]?.messages).toContainEqual(expect.objectContaining({ role: "tool", toolCallId: "call_graph",
    value: expect.objectContaining({ synthetic: true }) }));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(f.adapter.dispatchCount).toBe(1);
  const trace = trajectory(f.state, f.record);
  expect(trace.filter(e => e.detail.kind === "model-attempt").map(e => e.detail)).toMatchObject([
    { modelCallId: "turn-1", result: { attempt: 1, usage: { totalTokens: 60 } } },
    { modelCallId: "turn-2", result: { attempt: 1, usage: { totalTokens: 60 } } }]);
  expect(JSON.stringify(trace)).not.toMatch(/fixture-credential|Synthetic latency|functionName/);
});
