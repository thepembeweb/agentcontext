import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupServer } from "msw/node";
import { mockHandlers, resetMockState } from "./index";

const server = setupServer(...mockHandlers);

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());

describe("MSW HTTP parity", () => {
  it("lists and creates the same seeded state", async () => {
    resetMockState();
    const list = await fetch("http://agentcontext.test/api/v1/workspaces/workspace-platform/agents");
    expect(list.status).toBe(200);
    expect((await list.json()).data).toHaveLength(2);

    const create = await fetch("http://agentcontext.test/api/v1/workspaces/workspace-platform/agents", {
      method: "POST",
      headers: { "content-type": "application/json", "x-demo-principal": "owner" },
      body: JSON.stringify({ name: "MSW Investigator", archetype: "investigator" })
    });
    expect(create.status).toBe(201);
  });

  it("returns typed conflict and reset", async () => {
    resetMockState();
    const duplicate = await fetch("http://agentcontext.test/api/v1/workspaces/workspace-platform/agents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Lambda Investigator", archetype: "investigator" })
    });
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()).code).toBe("CONFLICT");

    const reset = await fetch("http://agentcontext.test/api/v1/demo/reset", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });
    expect(reset.status).toBe(204);
  });
});
