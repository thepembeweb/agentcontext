import { describe, expect, it } from "vitest";
import { cosineSimilarity, embedText } from "./retrieval";

describe("deterministic simulated embeddings", () => {
  it("is deterministic and self-similar for non-empty text", () => {
    const first = embedText("Checkout retries emit duplicate events.");
    const second = embedText("Checkout retries emit duplicate events.");
    expect([...first]).toEqual([...second]);
    expect(cosineSimilarity(first, second)).toBeCloseTo(1, 10);
  });

  it("scores overlapping vocabulary above unrelated text", () => {
    const corpus = embedText("Checkout retries emit duplicate events to the order queue.");
    const related = cosineSimilarity(embedText("duplicate checkout events"), corpus);
    const unrelated = cosineSimilarity(embedText("quarterly finance headcount forecast"), corpus);
    expect(related).toBeGreaterThan(unrelated);
    expect(related).toBeGreaterThan(0);
    expect(related).toBeLessThanOrEqual(1);
  });

  it("yields zero similarity for text without usable terms", () => {
    const empty = embedText("!!! ?");
    expect(cosineSimilarity(empty, embedText("checkout events"))).toBe(0);
  });
});
