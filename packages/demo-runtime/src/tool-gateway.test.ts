import { describe, expect, it } from "vitest";
import { ToolRegistry } from "@agentcontext/application/execution";
import { SyntheticMetricsAdapter, InMemoryToolResults } from "@agentcontext/adapters-mock/execution";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import { metricsRegistration } from "./tool-gateway";
import { compositionSeed } from "./agent-composition";
import { modelFixtureSchemas } from "./model-gateway";

const adapter = new SyntheticMetricsAdapter();
const def = compositionSeed.tools.find(t => t.id === metricsRegistration.tool.id)!;
const registry = () => new ToolRegistry([metricsRegistration], [adapter], modelFixtureSchemas);

describe("M3.7 exact executable registry", () => {
  it("resolves the exact definition, adapter and both executable schemas", () => {
    const resolved = registry().resolve(def);
    expect(resolved.adapter).toBe(adapter);
    expect(resolved.input).toBe(modelFixtureSchemas.resolve(def.inputSchema));
    expect(resolved.output).toBe(modelFixtureSchemas.resolve(def.outputSchema));
  });
  it.each(["tool", "adapter"])("rejects duplicate %s registration", which => {
    expect(() => new ToolRegistry(which === "tool" ? [metricsRegistration, metricsRegistration] : [],
      which === "adapter" ? [adapter, adapter] : [], modelFixtureSchemas)).toThrow(/Duplicate/);
  });
  it.each(["unknown", "catalog only", "missing adapter", "missing input", "missing output", "disabled", "wrong tool version",
    "pinned schema mismatch", "unsupported capability", "unknown effect"])("fails closed for %s", which => {
    const schemaRegistry = { resolve: (ref: typeof def.inputSchema) =>
      which === "missing input" && ref.id === def.inputSchema.id || which === "missing output" && ref.id === def.outputSchema.id
        ? null : modelFixtureSchemas.resolve(ref) };
    const reg = new ToolRegistry(which === "catalog only" ? [] : [metricsRegistration], which === "missing adapter" ? [] : [adapter], schemaRegistry);
    const current = { ...def, ...(which === "unknown" && { id: "unlisted" }),
      ...(which === "wrong tool version" && { version: def.version + 1 }), ...(which === "disabled" && { status: "disabled" as const }),
      ...(which === "pinned schema mismatch" && { inputSchema: { ...def.inputSchema, version: 2 } }),
      ...(which === "unsupported capability" && { connectorRequirement: { providerId: "aws", capabilities: ["lambda:configuration"] } }),
      ...(which === "unknown effect" && { sideEffect: "unknown" as typeof def.sideEffect }) };
    expect(() => reg.resolve(current)).toThrow();
  });
});

describe("M3.7 scoped protected results", () => {
  it("isolates identical opaque refs by execution, generation, workspace, organisation and invocation", () => {
    const results = new InMemoryToolResults();
    const scope = { id: "execution-a", simulationGeneration: 1, workspaceId: "ws-a", organisationId: "org-a" } as ExecutionRecord;
    const result = { tool: def, connectorId: "connector", resource: metricsRegistration.resource,
      attemptId: "attempt", argumentHash: "a".repeat(64), value: { synthetic: true } };
    results.put(scope, "invocation", "ref", result);
    expect(results.get(scope, "invocation", "ref")).toEqual(result);
    for (const change of [{ id: "other" }, { simulationGeneration: 2 }, { workspaceId: "other" }, { organisationId: "other" }]) {
      expect(results.get({ ...scope, ...change }, "invocation", "ref")).toBeNull();
    }
    expect(results.get(scope, "other", "ref")).toBeNull();
    expect(results.get(scope, "invocation", "other")).toBeNull();
    expect(() => results.put(scope, "invocation", "ref", result)).toThrow();
  });
});
