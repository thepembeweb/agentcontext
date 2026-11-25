import { describe, expect, it } from "vitest";
import { runGraphSmokeTest } from "./index";

describe("LangGraph smoke test", () => {
  it("executes two nodes with a scripted structured tool call", async () => {
    const result = await runGraphSmokeTest();
    expect(result.toolRequested).toBe("structured-tool:lambda-p95");
    expect(result.toolResult).toBe("scripted-result:lambda-p95");
    expect(result.output).toBe("scripted-result:lambda-p95|completed");
  });
});
