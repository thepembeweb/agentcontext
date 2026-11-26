import { describe, expect, it } from "vitest";
import type { IngestionJob, SourceSnapshot } from "@agentcontext/domain";
import { extractIngestion } from "./ingestion";

const job: IngestionJob = { id: "job", workspaceId: "workspace", sourceId: "source", snapshotIds: ["one", "two"],
  status: "running", currentStage: "extracting", attempt: 1, progress: 45, error: null,
  createdAt: "2026-01-01T00:00:00.000Z", startedAt: "2026-01-01T00:00:00.000Z", completedAt: null };
function snapshot(id: string, content: string): SourceSnapshot {
  return { id, workspaceId: "workspace", sourceId: "source", externalResourceId: id, sourceLocator: `fixture:${id}`,
    externalRevision: "v1", title: id, content, contentHash: "a".repeat(64), capturedAt: job.createdAt,
    sourceUpdatedAt: null, metadata: { kind: "connector", resourceId: "connector" } };
}

describe("deterministic ingestion extraction", () => {
  it("preserves evidence and identifies potential conflicts and missing context", async () => {
    const output = await extractIngestion(job, [
      snapshot("one", "# Architecture\r\nVisibility timeout is 180 seconds.\r\nAsynchronous processing is not documented."),
      snapshot("two", "Visibility timeout is 30 seconds; Checkout uses SQS.")
    ], async () => true);
    expect(output?.sources[0]?.content).not.toContain("\r");
    expect(output?.claims).toContainEqual({ statement: "Visibility timeout is 180 seconds.", snapshotId: "one",
      excerpt: "Visibility timeout is 180 seconds." });
    expect(output?.contradictions[0]?.snapshotIds).toEqual(["one", "two"]);
    expect(output?.entities.map((entity) => entity.name)).toContain("SQS");
    expect(output?.gaps).toHaveLength(1);
    expect(output?.questions).toHaveLength(1);
  });

  it("does not treat equivalent timeout units as conflicting and stops at cancellation", async () => {
    const inputs = [snapshot("one", "Timeout is 180 seconds."), snapshot("two", "Timeout is 3 minutes.")];
    expect((await extractIngestion(job, inputs, async () => true))?.contradictions).toEqual([]);
    let checks = 0;
    expect(await extractIngestion(job, inputs, async () => ++checks < 2)).toBeNull();
  });
});
