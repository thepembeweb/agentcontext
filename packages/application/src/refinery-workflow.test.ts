import { describe, expect, it } from "vitest";
import type { IngestionOutput } from "@agentcontext/domain";
import { initialRefineryPrompt, nextRefineryPrompt } from "./refinery-workflow";

const output: IngestionOutput = { jobId: "job", workspaceId: "workspace", sources: [], claims: [], entities: [],
  contradictions: [], gaps: ["The rationale is missing."], questions: ["Why is processing asynchronous?"] };

describe("scripted refinery questioning", () => {
  it("uses detected gaps and branches on a supported answer", () => {
    const first = initialRefineryPrompt(output);
    expect(first).toMatchObject({ text: "Why is processing asynchronous?", rationale: "The rationale is missing.", mode: "scripted" });
    expect(nextRefineryPrompt(first, "To decouple intake and allow independent scaling.")?.text)
      .toContain("downstream processing fails");
  });

  it("requests manual clarification instead of interpreting unsupported answers", () => {
    const first = initialRefineryPrompt(output);
    const clarification = nextRefineryPrompt(first, "It depends.");
    expect(clarification).toMatchObject({ mode: "manual", text: expect.stringContaining("clarify") });
    expect(nextRefineryPrompt(clarification!, "Some context")).toBeNull();
    expect(initialRefineryPrompt({ ...output, gaps: [], questions: [] }).mode).toBe("manual");
  });

  it("prioritises a contradiction, then asks an unaddressed source question", () => {
    const conflicting = { ...output, contradictions: [{ description: "Different timeout values.", snapshotIds: ["one", "two"] }] };
    const first = initialRefineryPrompt(conflicting);
    expect(first).toMatchObject({ mode: "manual", text: expect.stringContaining("Different timeout values.") });
    const next = nextRefineryPrompt(first, "The values apply to different services.", conflicting, [first.text]);
    expect(next?.text).toBe(output.questions[0]);
    expect(nextRefineryPrompt(first, "Already reviewed.", conflicting, [first.text, output.questions[0]!])).toBeNull();
  });
});
