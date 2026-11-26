import { describe, expect, it } from "vitest";
import { runGraphSmokeTest, runRefineryGraph } from "./index";

describe("LangGraph smoke test", () => {
  it("executes two nodes with a scripted structured tool call", async () => {
    const result = await runGraphSmokeTest();
    expect(result.toolRequested).toBe("structured-tool:lambda-p95");
    expect(result.toolResult).toBe("scripted-result:lambda-p95");
    expect(result.output).toBe("scripted-result:lambda-p95|completed");
  });

  describe("refinery graph", () => {
    it("returns a waiting checkpoint and resumes with a new transition", async () => {
      const waiting = await runRefineryGraph(async () => ({ status: "awaiting-answer", answers: [] as string[] }),
        (state) => state.status === "awaiting-answer");
      const resumed = await runRefineryGraph(async () => ({ status: "active", answers: [...waiting.answers, "manual answer"] }),
        (state) => state.status === "awaiting-answer");
      expect(resumed).toEqual({ status: "active", answers: ["manual answer"] });
    });
    it("surfaces transition failures", async () => {
      await expect(runRefineryGraph(async () => { throw new Error("transition failed"); }, () => false))
        .rejects.toThrow("transition failed");
    });
  });
});
