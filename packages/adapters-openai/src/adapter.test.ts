import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ModelRequest, ModelConfiguration, ModelMessage, VersionedReference } from "@agentcontext/domain";
import { DefaultModelGateway } from "@agentcontext/application";
import { ModelGatewayCodecs } from "@agentcontext/contracts/model-gateway";
import { authoringSchema } from "@agentcontext/domain";
import { demoModelScenario, modelFixtureSchemas, createDemoModelCatalog } from "@agentcontext/demo-runtime/model-gateway";
import { capabilities, createOpenAIAdapter, createOpenAIGateway, modelId, profile, quote } from "./index";
import { costMicros } from "./catalog";
import { functionName } from "./request";
import { project } from "./schema";
import { retryHint } from "./response";

const config: ModelConfiguration = { providerId: "openai", modelId, providerConfigurationVersion: 1, maxOutputTokens: 128 };
const tool = { id: "lambda-metrics", version: 1 };
const schema = { id: "schema-investigation-findings", version: 1 };
const tokens = { input_tokens: 40, output_tokens: 8, total_tokens: 48,
  input_tokens_details: { cached_tokens: 10 }, output_tokens_details: { reasoning_tokens: 2 } };
const outputText = (text: string) => ({ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] });
const fn = (id: string, name = functionName(tool), args = '{"functionName":"checkout","minutes":15}') =>
  ({ type: "function_call", name, call_id: id, arguments: args });
const raw = (output: unknown[], fields: Record<string, unknown> = {}) => ({ object: "response", status: "completed",
  model: modelId, output, usage: tokens, ...fields });
const success = raw([outputText("done")]);
const clock = { now: () => new Date() };
const scheduler = { schedule(ms: number, cb: () => void) { const timer = setTimeout(cb, ms); return () => clearTimeout(timer); } };
const options = { credential: () => "test-secret", clock, scheduler, schemas: modelFixtureSchemas, tools: createDemoModelCatalog() };
const trusted = ["Trusted fixture instructions."];
const controls = { policy: {}, remaining: {}, trustedSystemMessages: trusted };
function setup(replies: unknown[] = [success]) {
  const bodies: Record<string, unknown>[] = [];
  const fetch: typeof globalThis.fetch = vi.fn(async (url, init) => {
    expect(String(url)).toBe("https://api.openai.com/v1/responses");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-secret");
    bodies.push(JSON.parse(String(init?.body)));
    const reply = replies.shift();
    if (!reply) throw new Error("Unexpected dispatch");
    return reply instanceof Response ? reply : Response.json(reply);
  });
  const gateway = createOpenAIGateway({ ...options, fetch });
  const base = demoModelScenario("single-tool", "execution", "logical").request;
  const request: ModelRequest = { ...base, messages: [{ role: "system", text: trusted[0]! }, { role: "user", text: "read synthetic evidence" }],
    composition: { ...base.composition, modelConfiguration: config, executionLimits: {
      maxSteps: 10, maxToolInvocations: 4, maxDurationMs: 5000, maxRetries: 1 } }, tools: [] };
  return { bodies, gateway, request, invoke: (req: ModelRequest = request) => gateway.invoke(req, controls) };
}
const withModel = (r: ModelRequest, overrides: Partial<ModelConfiguration>): ModelRequest => ({
  ...r, composition: { ...r.composition, modelConfiguration: { ...config, ...overrides } } });

describe("Responses wire projection through the real gateway", () => {
  it("pins ordered authority, exact tools, limits and sampling; replays multiple proposals after restart", async () => {
    const f = setup([raw([outputText("Checking."), fn("call_A"), fn("call_B")])]);
    const request = withModel({ ...f.request, tools: [tool], limits: { maxTotalTokens: profile.maxInputTokens + 40 } },
      { generation: { temperature: 0, topP: 1 } });
    const result = await f.invoke(request);
    expect(result.outcome.kind).toBe("tool-calls");
    if (result.outcome.kind !== "tool-calls") throw new Error("Missing proposals");
    expect(result.outcome.calls.map(c => [c.id, c.modelCallId, c.tool])).toEqual([["call_A", "logical", tool], ["call_B", "logical", tool]]);
    expect(f.bodies[0]).toMatchObject({ model: modelId, store: false, truncation: "disabled", service_tier: "default",
      temperature: 0, top_p: 1, max_output_tokens: 40, input: [{ role: "developer", content: trusted[0] },
        { role: "user", content: "read synthetic evidence" }], tools: [{ name: functionName(tool), type: "function", strict: true,
          parameters: { required: ["functionName", "minutes"], additionalProperties: false } }] });
    expect(Object.keys(f.bodies[0]!).sort()).toEqual(["input","max_output_tokens","model","reasoning","service_tier","store","stream","temperature","tools","top_p","truncation"].sort());
    const messages: ModelMessage[] = [...request.messages, { role: "assistant", toolCalls: result.outcome.calls, text: result.outcome.text },
      { role: "tool", toolCallId: "call_B", value: { status: "denied" } }, { role: "tool", toolCallId: "call_A", value: { p95Ms: 25 } }];
    const resumed = setup();
    expect((await resumed.invoke({ ...request, modelCallId: "next", tools: [], messages })).outcome).toEqual({ kind: "text", text: "done" });
    expect(resumed.bodies[0]).toMatchObject({ tools: [], input: [expect.anything(), expect.anything(),
      { role: "assistant", content: "Checking.", phase: "commentary" }, fn("call_A"), fn("call_B"),
      { type: "function_call_output", call_id: "call_B", output: '{"status":"denied"}' },
      { type: "function_call_output", call_id: "call_A", output: '{"p95Ms":25}' }] });
  });
  it.each([
    [{ modelId: "gpt-unknown" }, false], [{ providerConfigurationVersion: 2 }, false],
    [{ reasoningEffort: "minimal" }, false], [{ reasoningEffort: "medium", generation: { topP: 0.5 } }, false],
    [{ reasoningEffort: "high" }, true], [{ outputSchema: { ...schema, version: 2 } }, false]
  ] as const)("rejects incompatible pins before dispatch %j", async (model, tools) => {
    const f = setup();
    const r = await f.invoke(withModel({ ...f.request, tools: tools ? [tool] : [] }, model));
    expect(r).toMatchObject({ outcome: { code: "unsupported_model_configuration" }, attempts: [] });
    expect(f.bodies).toHaveLength(0);
  });
  it.each([{ maxTotalTokens: profile.maxInputTokens }, { maxCostUsdMicros: 1 }, { maxOutputTokens: 15 }])("rejects insufficient %j", async limits => {
    const f = setup();
    expect(await f.invoke({ ...f.request, limits })).toMatchObject({ outcome: { code: "budget_exhausted" }, attempts: [] });
    expect(f.bodies).toHaveLength(0);
  });
  it("refuses dispatch when a trusted quote is unavailable under finite limits", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const adapter = createOpenAIAdapter({ ...options, fetch });
    const gateway = new DefaultModelGateway({ clock, scheduler, codecs: ModelGatewayCodecs, schemas: modelFixtureSchemas,
      catalog: { findTool: r => options.tools.findTool(r), findModelCapabilities: async (p,m) => capabilities(p,m) },
      providers: new Map([["openai", { ...adapter, estimate: () => null }]]) });
    const r = await gateway.invoke(setup().request, { ...controls, remaining: { maxCostUsdMicros: 60000 } });
    expect(r).toMatchObject({ outcome: { code: "usage_unavailable" }, attempts: [] });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("retains observed tokens without claiming a price for another service tier or missing cache split", async () => {
    const f = setup([raw([outputText("x")], { service_tier: "priority" }),
      raw([outputText("x")], { usage: { input_tokens: 40, output_tokens: 8, total_tokens: 48 } })]);
    const mismatched = await f.invoke();
    expect(mismatched.outcome).toMatchObject({ code: "invalid_provider_response" });
    expect(mismatched.usage?.totalTokens).toBe(48);
    expect(mismatched.usage?.costUsdMicros).toBeUndefined();
    const missing = await f.invoke({ ...f.request, limits: { maxCostUsdMicros: 60000 } });
    expect(missing.outcome).toMatchObject({ code: "usage_unavailable" });
    expect(missing.usage?.cachedInputTokens).toBeUndefined();
    expect(missing.usage?.costUsdMicros).toBeUndefined();
  });
  it("enforces exact structured schema after strict projection", async () => {
    const f = setup([raw([outputText('{"summary":"observed","p95Ms":25}')]), raw([outputText('{"summary":"","p95Ms":25}')])]);
    const r = withModel(f.request, { outputSchema: schema });
    expect((await f.invoke(r)).outcome).toMatchObject({ kind: "structured", schema, value: { p95Ms: 25 } });
    expect(f.bodies[0]).toMatchObject({ text: { format: { type: "json_schema", strict: true, schema: {
      required: ["summary","p95Ms"], properties: { p95Ms: { type: "number", minimum: 0 } }, additionalProperties: false } } } });
    expect(await f.invoke(r)).toMatchObject({ outcome: { code: "invalid_structured_output" }, usage: { totalTokens: 48 } });
  });
  it.each(["answer", "clarification"])("unwraps a registered knowledge union %s", async kind => {
    const value = kind === "answer" ? { kind, answer: "Synthetic", citations: ["chunk-1"] } : { kind, question: "Which window?" };
    const f = setup([raw([outputText(JSON.stringify({ value }))])]);
    expect((await f.invoke(withModel(f.request, { outputSchema: { id: "schema-knowledge-response", version: 1 } }))).outcome)
      .toMatchObject({ kind: "structured", value });
    expect(f.bodies[0]).toMatchObject({ text: { format: { schema: { properties: { value: { anyOf: expect.any(Array) } } } } } });
  });
  it.each([
    [fn("valid"), fn("bad", "unknown")], [fn("duplicate"), fn("duplicate")], [fn("a", undefined, "{")],
    [fn("a", undefined, '{"minutes":2}')], [fn("bad id")], [fn("a", undefined, " ".repeat(17000))],
    [{ type: "web_search_call" }], [outputText("valid"), { type: "future" }],
    [outputText("text"), { ...outputText(""), content: [{ type: "refusal", refusal: "private" }] }]
  ])("rejects an entire malformed or ambiguous batch", async (...items) => {
    const f = setup([raw(items)]);
    expect(await f.invoke({ ...f.request, tools: [tool] })).toMatchObject({ outcome: { code: "invalid_provider_response" }, usage: { totalTokens: 48 } });
  });
  it("preserves refusal, incomplete, failed and invalid spend; discards private reasoning", async () => {
    const f = setup([raw([{ ...outputText(""), content: [{ type: "refusal", refusal: "private" }] }]),
      raw([outputText("{")], { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }),
      raw([], { status: "failed", error: { code: "invalid_prompt", message: "test-secret" } }), raw([], { output: null }),
      raw([{ type: "reasoning", encrypted_content: "private" }, outputText("done")])]);
    const outcomes = [{ kind: "refusal" }, { kind: "incomplete", reason: "length" }, { code: "permanent_provider_failure" },
      { code: "invalid_provider_response" }, { kind: "text", text: "done" }];
    for (const outcome of outcomes) {
      const r = await f.invoke(withModel(f.request, { reasoningEffort: "low" }));
      expect(r).toMatchObject({ outcome, usage: { inputTokens: 40, outputTokens: 8, totalTokens: 48, cachedInputTokens: 10,
        reasoningTokens: 2, costUsdMicros: 17 } });
      expect(JSON.stringify(r)).not.toMatch(/private|test-secret/);
    }
    expect(f.bodies[0]).toMatchObject({ reasoning: { effort: "low" } });
  });
  it("retains unknown and over-budget spend", async () => {
    const f = setup([raw([outputText("x")], { usage: null }), raw([outputText("x")], { usage: { ...tokens, total_tokens: -1 } }),
      raw([outputText("x")], { usage: { ...tokens, output_tokens: 160, total_tokens: 200 } })]);
    const finite = { ...f.request, limits: { maxTotalTokens: 300000 } };
    expect(await f.invoke(finite)).toMatchObject({ outcome: { code: "usage_unavailable" }, usageComplete: false });
    expect(await f.invoke()).toMatchObject({ outcome: { code: "invalid_provider_response" }, usageComplete: false });
    expect(await f.invoke(finite)).toMatchObject({ outcome: { code: "budget_exhausted" }, usage: { outputTokens: 160, totalTokens: 200 } });
  });
});

describe("SDK failures and control", () => {
  function error(status: number, code: string, after = "") {
    return Response.json({ error: { code, message: "test-secret" } }, { status, headers: after ? { "retry-after": after } : {} });
  }
  it.each([[401,"invalid_api_key","permanent_provider_failure"],[403,"permission_denied","permanent_provider_failure"],
    [429,"insufficient_quota","permanent_provider_failure"],[404,"model_not_found","provider_unavailable"],
    [400,"context_length_exceeded","invalid_request"],[408,"timeout","timeout"]] as const)("sanitises HTTP %s %s", async (status, code, expected) => {
    const f = setup([error(status, code)]);
    const r = await f.invoke();
    expect(r).toMatchObject({ outcome: { code: expected }, usageComplete: false });
    expect(f.bodies).toHaveLength(1);
    expect(JSON.stringify(r)).not.toContain("test-secret");
  });
  it.each([429,503])("only the gateway retries HTTP %s and a long hint suppresses retry", async status => {
    const f = setup([error(status,"busy"), success, error(status,"busy","5")]);
    expect(await f.invoke()).toMatchObject({ outcome: { kind: "text" }, attempts: [{ attempt: 1 }, { attempt: 2 }], usageComplete: false });
    expect((await f.invoke()).attempts).toHaveLength(1);
    expect(f.bodies).toHaveLength(3);
  });
  it("parses fractional, millisecond and HTTP-date retry hints without sleeping", () => {
    expect(retryHint(new Headers({ "retry-after": "0.125" }), 0)).toBe(125);
    expect(retryHint(new Headers({ "retry-after-ms": "41.5" }), 0)).toBe(42);
    expect(retryHint(new Headers({ "retry-after": "Thu, 01 Jan 1970 00:00:03 GMT" }), 0)).toBe(3000);
    expect(retryHint(new Headers({ "retry-after": "-1" }), 0)).toBeUndefined();
  });
  it.each(["cancel","timeout"])("propagates %s to HTTP and fences a late reply", async action => {
    let enter!: () => void, finish!: (r: Response) => void;
    const entered = new Promise<void>(r => { enter = r; });
    let signal: AbortSignal | null | undefined;
    const fetch = vi.fn<typeof globalThis.fetch>((_url, init) => {
      signal = init?.signal; enter(); return new Promise<Response>(r => { finish = r; });
    });
    const gateway = createOpenAIGateway({ ...options, fetch });
    const controller = new AbortController();
    const r = setup().request;
    if (action === "cancel") {
      expect((await gateway.invoke(r, { ...controls, signal: AbortSignal.abort() })).attempts).toHaveLength(0);
    }
    const result = gateway.invoke({ ...r, limits: { timeoutMs: action === "cancel" ? 5000 : 100 } }, { ...controls, signal: controller.signal });
    await entered;
    if (action === "cancel") controller.abort();
    expect((await result).outcome).toMatchObject({ code: action === "cancel" ? "cancelled" : "timeout" });
    expect(signal?.aborted).toBe(true);
    finish(Response.json(success));
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("charges both attempts against the finite grant and sends the reduced allowance on retry", async () => {
    const busy = Response.json({ error: { code: "rate_limit_exceeded", usage: tokens } }, { status: 429 });
    const f = setup([busy, success]);
    const r = await f.invoke({ ...f.request, limits: { maxTotalTokens: profile.maxInputTokens + 100, maxCostUsdMicros: 56000 } });
    expect(f.bodies.map(b => b.max_output_tokens)).toEqual([100,52]);
    expect(r).toMatchObject({ outcome: { kind: "text" }, usageComplete: true, usage: { totalTokens: 96, costUsdMicros: 34 },
      metadata: { providerConfigurationVersion: 1 } });
  });
  it("does not repeat an ambiguous network interruption", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error("test-secret"));
    const result = await createOpenAIGateway({ ...options, fetch }).invoke(setup().request, controls);
    expect(result).toMatchObject({ outcome: { code: "permanent_provider_failure" }, usageComplete: false });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain("test-secret");
  });
  it("blocks credential-shaped input and output and untrusted system prefixes", async () => {
    const sensitive = "sk-proj-" + "X".repeat(38);
    const f = setup([raw([outputText(sensitive)])]);
    const r = await f.invoke({ ...f.request, messages: [{ role: "system", text: "foreign" }, ...f.request.messages] });
    expect(r.attempts).toHaveLength(0);
    expect((await f.invoke({ ...f.request, messages: [...f.request.messages, { role: "user", text: sensitive }] })).attempts).toHaveLength(0);
    expect((await f.invoke()).outcome).toMatchObject({ code: "output_withheld" });
    expect(f.bodies).toHaveLength(1);
  });
  it("requires explicit credentials and sanitises credential source failures", () => {
    for (const credential of [() => "", () => { throw new Error("test-secret"); }]) {
      expect(() => createOpenAIAdapter({ ...options, credential })).toThrow(/^Invalid trusted OpenAI server configuration$/);
    }
  });
});

describe("versioned projections, quote and price", () => {
  it("maps punctuation, length and version without collisions", () => {
    const refs = ["tool", "tool.name", "tool:name", "tool_name", "a".repeat(120)].flatMap(id => [1, 2].map(version => ({ id, version })));
    const names = refs.map(functionName);
    expect(names.every(n => /^[a-zA-Z0-9_-]{1,64}$/.test(n))).toBe(true);
    expect(new Set(names).size).toBe(names.length);
  });
  it("compiles knowledge and Lambda tool registrations and terminal decision schemas", () => {
    const refs: [string, number, boolean][] = [
      ["knowledge-decision",1,false],["investigation-decision",1,false],["lambda-library-ack",1,false],["jira-follow-up-ack",1,false],
      ["search-published-input",2,true],["search-published-input",3,true],["exact-citation-input",2,true],
      ["lambda-list-input",2,true],["lambda-config-input",2,true],["lambda-metrics-input",2,true],["lambda-logs-input",1,true]];
    for (const [id, version, tool] of refs) {
      const ref: VersionedReference = { id: "schema-" + id, version };
      expect(project(modelFixtureSchemas.resolve(ref), tool).schema, id).toMatchObject({ type: "object" });
    }
    expect(() => project(modelFixtureSchemas.resolve(authoringSchema), false)).toThrow();
    expect(() => project(z.object({ x: z.date() }), false)).toThrow();
    expect(() => project(z.object({ x: z.string().transform(x => x.length) }), false)).toThrow();
    expect(() => project(z.object({ x: z.string().toUpperCase() }), false)).toThrow();
    expect(() => project(z.object({ x: z.coerce.number() }), false)).toThrow();
    expect(() => project(null, false)).toThrow();
  });
  it("quotes the full admitted input including framing regardless of payload shape", () => {
    expect(quote("openai", modelId)).toEqual({ maxInputTokens: 272000, maxBaseCostUsdMicros: 54400, maxOutputTokenCostUsdMicros: 2 });
    expect(quote("openai","unknown")).toBeNull();
    expect(quote("other",modelId)).toBeNull();
  });
  it.each(["short", "🌍é".repeat(8000)])("covers input framing and Unicode with one immutable bound", async text => {
    const f = setup();
    const r = await f.invoke({ ...f.request, messages: [...f.request.messages, { role: "user", text }],
      limits: { maxTotalTokens: profile.maxInputTokens + 128 } });
    expect(r.outcome.kind).toBe("text");
    expect(r.usage?.inputTokens).toBeLessThanOrEqual(profile.maxInputTokens);
  });
  it("rounds once with exact arithmetic and declines unknown prices and overflow", () => {
    expect(costMicros(modelId,0,0,0)).toBe(0);
    expect(costMicros(modelId,100,2,50)).toBe(14);
    expect(costMicros(modelId,1,0,1)).toBe(1);
    expect(costMicros(modelId,Number.MAX_SAFE_INTEGER,0,0)).toBe(1801439850948199);
    expect(costMicros(modelId,0,Number.MAX_SAFE_INTEGER,0)).toBeUndefined();
    expect(costMicros(modelId,1,1,2)).toBeUndefined();
    expect(costMicros("unknown",1,1,0)).toBeUndefined();
  });
});
