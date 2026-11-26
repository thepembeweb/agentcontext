import { describe, expect, it } from "vitest";
import { caseMetrics } from "./evaluation";

const testCase = (relevanceLabels: { documentId: string; chunkId: string | null; relevance: number }[]) => ({
  query: "query",
  principalId: "user-1",
  relevanceLabels,
  expectedCitationRevisionIds: [],
  expectedEvidenceAvailability: "sufficient" as const
});

const result = (documentId: string, chunkId: string) => ({ documentId, chunkId });

describe("retrieval evaluation metrics", () => {
  it("uses fixed-k precision and credits a document only once across matching chunks", () => {
    const metrics = caseMetrics(testCase([
      { documentId: "doc-a", chunkId: null, relevance: 3 },
      { documentId: "doc-b", chunkId: null, relevance: 1 }
    ]), [result("doc-a", "a-1"), result("doc-a", "a-2"), result("other", "x"), result("doc-b", "b-1")], 5);

    expect(metrics.precisionAtK).toBe(0.4);
    expect(metrics.recallAtK).toBe(1);
    expect(metrics.hitRateAtK).toBe(1);
    expect(metrics.reciprocalRank).toBe(1);
    expect(metrics.ndcgAtK).toBeCloseTo((7 + 1 / Math.log2(5)) / (7 + 1 / Math.log2(3)), 10);
  });

  it("scores chunk labels exactly and keeps the fixed denominator with fewer than k results", () => {
    const metrics = caseMetrics(testCase([
      { documentId: "doc-a", chunkId: "right", relevance: 2 }
    ]), [result("doc-a", "wrong"), result("doc-a", "right")], 4);

    expect(metrics.precisionAtK).toBe(0.25);
    expect(metrics.recallAtK).toBe(1);
    expect(metrics.hitRateAtK).toBe(1);
    expect(metrics.reciprocalRank).toBe(0.5);
    expect(metrics.ndcgAtK).toBeCloseTo(1 / Math.log2(3), 14);
  });

  it("returns null metrics when no positive relevance labels exist", () => {
    expect(caseMetrics(testCase([{ documentId: "doc-a", chunkId: null, relevance: 0 }]), [], 3)).toEqual({
      precisionAtK: null,
      recallAtK: null,
      hitRateAtK: null,
      reciprocalRank: null,
      ndcgAtK: null
    });
  });
});
