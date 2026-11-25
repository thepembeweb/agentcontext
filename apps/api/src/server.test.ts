import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupServer } from "msw/node";
import { apiContract, ApiError } from "@agentcontext/contracts";
import { createContractHandler, createMockHandlers } from "@agentcontext/mock-handlers";
import { buildServer } from "./server";

type Operation = keyof typeof apiContract;
interface RequestOptions {
  id?: string;
  principal?: string;
  body?: string;
}
interface HttpResult { status: number; body: unknown }
type Send = (operation: Operation, options?: RequestOptions) => Promise<HttpResult>;
const owner = "owner";

describe("MSW contract handler factory", () => {
  it.each(["GET", "POST", "PUT", "PATCH", "DELETE"])("preserves %s requests", async (method) => {
    const handler = createContractHandler({ method, path: "/test/:id" }, async (request) => ({
      status: 200,
      body: { params: request.params, query: request.query, body: request.body ?? null }
    }));
    const server = setupServer(handler);
    server.listen({ onUnhandledRequest: "error" });
    try {
      const response = await fetch("http://agentcontext.test/test/item?tag=one&tag=two", {
        method,
        ...(method === "GET" ? {} : { body: "{\"value\":1}" })
      });
      expect(await response.json()).toEqual({
        params: { id: "item" },
        query: { tag: ["one", "two"] },
        body: method === "GET" ? null : "{\"value\":1}"
      });
    } finally {
      server.close();
    }
  });

  it("rejects unsupported methods", () => {
    expect(() => createContractHandler({ method: "HEAD", path: "/test" }, async () => ({ status: 200, body: null })))
      .toThrow("Unsupported HTTP method: HEAD");
  });
});

function url(operation: Operation, id = "workspace-platform") {
  return apiContract[operation].path.replace(":id", encodeURIComponent(id));
}

for (const mode of ["mock", "simulated"] as const) {
  describe(`${mode} HTTP contract`, () => {
    let send: Send;
    let close: () => Promise<void>;
    let failClock = false;
    const clock = { now: () => {
      if (failClock) throw new Error("Injected clock failure");
      return new Date("2026-11-25T19:53:57.589Z");
    } };
    beforeEach(async () => {
      failClock = false;
      if (mode === "mock") {
        const server = setupServer(...createMockHandlers(clock));
        server.listen({ onUnhandledRequest: "error" });
        send = async (operation, options = {}) => {
          const response = await fetch(`http://agentcontext.test${url(operation, options.id)}`, {
            method: apiContract[operation].method,
            headers: {
              ...(options.principal ? { "x-demo-principal": options.principal } : {}),
              ...(options.body !== undefined ? { "content-type": "application/json" } : {})
            },
            ...(options.body !== undefined ? { body: options.body } : {})
          });
          return { status: response.status, body: response.status === 204 ? null : await response.json() as unknown };
        };
        close = async () => { server.close(); };
      } else {
        const app = buildServer(clock);
        send = async (operation, options = {}) => {
          const response = await app.inject({
            method: apiContract[operation].method,
            url: url(operation, options.id),
            headers: {
              ...(options.principal ? { "x-demo-principal": options.principal } : {}),
              ...(options.body !== undefined ? { "content-type": "application/json" } : {})
            },
            ...(options.body !== undefined ? { payload: options.body } : {})
          });
          return { status: response.statusCode, body: response.statusCode === 204 ? null : response.json() as unknown };
        };
        close = () => app.close();
      }
    });
    afterEach(async () => { await close(); });

    async function check(operation: Operation, expected: number, options?: RequestOptions) {
      const response = await send(operation, options);
      expect(response.status).toBe(expected);
      const schemas: Record<number, { parse: (value: unknown) => unknown }> = apiContract[operation].responses;
      expect(schemas[response.status], `${operation} returned undeclared ${response.status}`).toBeDefined();
      schemas[response.status]?.parse(response.body);
      return response.body;
    }

    it("covers every contract operation and verifies health mode", async () => {
      const coverage = ["health", "listAgents", "createAgent", "resetDemo"] satisfies Operation[];
      expect(coverage.sort()).toEqual(Object.keys(apiContract).sort());
      expect(await check("health", 200)).toMatchObject({ status: "ok", mode });
      await check("listAgents", 200, { principal: owner });
      await check("createAgent", 201, { principal: owner, body: JSON.stringify({ name: "Coverage", archetype: "workflow" }) });
      await check("resetDemo", 204, { principal: owner, body: "{}" });
    });

    it("creates and reads workspace-scoped state, then resets ids and seed", async () => {
      const initial = await check("listAgents", 200, { principal: owner }) as { data: { id: string }[] };
      const body = JSON.stringify({ name: "New Agent", archetype: "workflow" });
      const first = await check("createAgent", 201, { principal: owner, body }) as { data: { id: string; workspaceId: string } };
      expect(first.data.workspaceId).toBe("workspace-platform");
      expect((await check("listAgents", 200, { principal: owner }) as { data: unknown[] }).data).toHaveLength(initial.data.length + 1);
      await check("resetDemo", 204, { principal: owner, body: "{}" });
      expect((await check("listAgents", 200, { principal: owner }) as { data: unknown[] }).data).toHaveLength(initial.data.length);
      const second = await check("createAgent", 201, { principal: owner, body }) as { data: { id: string } };
      expect(second.data.id).toBe(first.data.id);
    });

    it("rejects missing and invalid identities on protected operations", async () => {
      for (const operation of ["listAgents", "createAgent", "resetDemo"] as const) {
        for (const identity of [undefined, "invalid"]) {
          const options = { ...(identity ? { principal: identity } : {}), ...(operation === "listAgents" ? {} : { body: "{}" }) };
          expect(ApiError.parse(await check(operation, 401, options)).code).toBe("UNAUTHORIZED");
        }
      }
    });

    it("distinguishes read, create and reset permissions", async () => {
      await check("listAgents", 200, { principal: "viewer" });
      await check("listAgents", 403, { principal: "viewer", id: "workspace-restricted" });
      await check("createAgent", 403, { principal: "viewer", body: JSON.stringify({ name: "Denied", archetype: "workflow" }) });
      await check("createAgent", 201, { principal: "editor", body: JSON.stringify({ name: "Editor", archetype: "workflow" }) });
      await check("resetDemo", 403, { principal: "editor", body: "{}" });
      expect((await check("listAgents", 200, { principal: owner }) as { data: unknown[] }).data).toHaveLength(3);
      expect((await check("listAgents", 200, { principal: owner, id: "workspace-restricted" }) as { data: unknown[] }).data).toHaveLength(1);
    });

    it("returns missing workspace and duplicate errors", async () => {
      await check("listAgents", 404, { principal: owner, id: "missing" });
      await check("createAgent", 404, { principal: owner, id: "missing", body: JSON.stringify({ name: "Test", archetype: "workflow" }) });
      await check("createAgent", 409, { principal: owner, body: JSON.stringify({ name: "lambda investigator", archetype: "workflow" }) });
    });

    it("rejects invalid and malformed JSON consistently", async () => {
      for (const operation of ["createAgent", "resetDemo"] as const) {
        expect(ApiError.parse(await check(operation, 400, { principal: owner, body: "{" })).message).toBe("Request body must be valid JSON");
        expect(ApiError.parse(await check(operation, 400, { principal: owner, body: "" })).message).toBe("Request body must be valid JSON");
        await check(operation, 400, { principal: owner, body: "null" });
        await check(operation, 400, { principal: owner, body: "[]" });
      }
      await check("createAgent", 400, { principal: owner, body: JSON.stringify({ name: "", archetype: "workflow" }) });
      await check("resetDemo", 400, { principal: owner, body: JSON.stringify({ extra: true }) });
    });

    it("returns request-specific ids and validates internal errors", async () => {
      const first = ApiError.parse(await check("listAgents", 401));
      const second = ApiError.parse(await check("listAgents", 401));
      expect(first.requestId).not.toBe(second.requestId);
      failClock = true;
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        expect(ApiError.parse(await check("health", 500)).code).toBe("INTERNAL");
        expect(log).toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });

    if (mode === "mock") {
      it("fails closed for unhandled requests", async () => {
        await expect(fetch("http://agentcontext.test/api/v1/unhandled")).rejects.toThrow();
      });
    }
  });
}
