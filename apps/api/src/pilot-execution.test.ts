import { afterEach, expect, it, vi } from "vitest";
import { composeExecution } from "./pilot-execution";

afterEach(() => vi.unstubAllEnvs());

it("requires explicit pilot mode and supplies no connector or model transport", async () => {
  vi.stubEnv("AGENTCONTEXT_PILOT", undefined);
  expect(() => composeExecution()).toThrow("Pilot composition is disabled");
  vi.stubEnv("AGENTCONTEXT_PILOT", "true");
  const dependencies = composeExecution();
  expect(dependencies).not.toHaveProperty("aws");
  expect(dependencies).not.toHaveProperty("github");
  expect(dependencies).not.toHaveProperty("jira");
  await expect(dependencies.model.invoke({} as never, {} as never)).rejects.toThrow("Model and connector dispatch are disabled");
});
