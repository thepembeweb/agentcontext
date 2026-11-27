import { describe, expect, it } from "vitest";
import type { KnowledgeDocument, KnowledgeSource, Publication, RefineryRecord, SourceSnapshot } from "@agentcontext/domain";
import type { PublicationDirectory, RefineryDirectory } from "@agentcontext/ports";
import { AuthorisationStateChangedError } from "./authorisation";
import { KnowledgeFreshnessService } from "./freshness";
import type { KnowledgeService } from "./knowledge";
import type { SourceService } from "./sources";
import type { RequestActor } from "./workspaces";

const timestamp = "2026-11-25T19:53:57.589Z";
const later = "2026-11-25T20:53:57.589Z";
const actor = { principalId: "user", organisationId: "org", requestId: "request" } as RequestActor;

const document: KnowledgeDocument = {
  id: "doc", organisationId: "org", workspaceId: "ws", collectionId: "col", title: "Derived",
  slug: "derived", description: "", tags: [], status: "published", currentDraftRevisionId: "rev-1",
  publishedRevisionId: "rev-1", searchableRevisionId: "rev-1", sourceNote: null,
  refinerySource: { sourceId: "source", sessionId: "session" },
  createdBy: "user", createdAt: timestamp, updatedAt: timestamp, archivedAt: null
};

const publication: Publication = {
  id: "pub", workspaceId: "ws", documentId: "doc", revisionId: "rev-1", approvedBy: "reviewer",
  publishedBy: "user", publishedAt: timestamp, status: "published", indexingStatus: "indexed", indexingAttempt: 1
};

function snapshot(id: string, externalResourceId: string, contentHash: string, capturedAt: string): SourceSnapshot {
  return { id, workspaceId: "ws", sourceId: "source", externalResourceId, sourceLocator: `synthetic:${externalResourceId}`,
    externalRevision: null, title: externalResourceId, content: contentHash, contentHash, capturedAt,
    sourceUpdatedAt: null, metadata: {} };
}

// Published basis: resource-a@a1, resource-b@b1. Last successful sync: resource-a@a2 (changed
// content), resource-c@c1 (added); resource-b is absent (removed).
const snapshots = [
  snapshot("snap-a1", "resource-a", "a".repeat(64), timestamp),
  snapshot("snap-b1", "resource-b", "b".repeat(64), timestamp),
  snapshot("snap-a2", "resource-a", "c".repeat(64), later),
  snapshot("snap-c1", "resource-c", "d".repeat(64), later)
];

const source = {
  id: "source", workspaceId: "ws", name: "Notes", type: "quick-notes", connectorId: null,
  configuration: { noteIds: ["note"] }, syncStatus: "succeeded", lastSyncedAt: later,
  lastSuccessfulSyncAt: later, currentSnapshotIds: ["snap-a2", "snap-c1"],
  createdBy: "user", createdAt: timestamp, updatedAt: later
} as KnowledgeSource;

const record = { session: { id: "session", workspaceId: "ws", sourceSnapshotIds: ["snap-a1", "snap-b1"] },
  ingestionJobId: "job" } as unknown as RefineryRecord;

function service(snapshotsPerCall: readonly (readonly KnowledgeDocument[])[], validUntil: number | null = null,
  sourceOptions: {
    source?: KnowledgeSource;
    listSnapshotsWithValidity?: SourceService["listSnapshotsWithValidity"];
  } = {}) {
  let call = 0;
  const sourceValue = sourceOptions.source ?? source;
  return new KnowledgeFreshnessService({
    knowledge: {
      retrievalSnapshot: async () => ({
        documents: snapshotsPerCall[Math.min(call++, snapshotsPerCall.length - 1)]!,
        accessRevision: 7, validUntil
      }),
      listCollections: async () => [{ id: "col", organisationId: "org", workspaceId: "ws", name: "Col",
        description: "", tags: [], status: "active", reviewIntervalDays: null,
        createdBy: "user", createdAt: timestamp, updatedAt: timestamp }]
    } as unknown as KnowledgeService,
    publications: { listReviews: async () => [], findReview: async () => null,
      listPublications: async () => [publication], listAllPublications: async () => [publication] } as PublicationDirectory,
    refinery: { list: async () => [record], find: async () => record } as RefineryDirectory,
    sources: {
      getSource: async () => sourceValue,
      listSnapshotsWithValidity: sourceOptions.listSnapshotsWithValidity ??
        (async () => ({ snapshots, accessRevision: 7, validUntil: null }))
    } as Pick<SourceService, "getSource" | "listSnapshotsWithValidity">,
    clock: { now: () => new Date(later) }
  });
}

describe("multi-resource source freshness", () => {
  it("detects changed, added and removed resources by stable identifier", async () => {
    const [entry] = await service([[document]]).overview(actor, "ws");
    expect(entry?.source).toMatchObject({
      sourceId: "source",
      publishedSnapshotIds: ["snap-a1", "snap-b1"],
      changedResourceIds: ["resource-a"],
      addedResourceIds: ["resource-c"],
      removedResourceIds: ["resource-b"],
      hasNewerSourceMaterial: true
    });
    // The globally latest snapshot alone no longer drives the comparison.
    expect(entry?.source?.latestSnapshotId).toBe("snap-c1");
  });

  it("omits a newly acquired snapshot when its resource access is denied", async () => {
    const secretCapturedAt = "2026-11-25T21:53:57.589Z";
    const newlyAcquired = snapshot("snap-secret", "resource-secret", "e".repeat(64), secretCapturedAt);
    const currentSource = { ...source, currentSnapshotIds: ["snap-a2", "snap-b1", newlyAcquired.id] };
    let read = 0;
    const authorizedSnapshots = async () => ({
      // Final authorisation denies the new resource while the published document remains accessible.
      snapshots: read++ === 0 ? [...snapshots, newlyAcquired] : snapshots,
      accessRevision: 7,
      validUntil: null
    });

    const overview = await service([[document]], null, {
      source: currentSource,
      listSnapshotsWithValidity: authorizedSnapshots
    }).overview(actor, "ws");

    expect(overview).toHaveLength(1);
    expect(overview[0]?.documentId).toBe(document.id);
    expect(overview[0]?.source).toMatchObject({
      latestSnapshotId: "snap-c1",
      latestSnapshotCapturedAt: later,
      publishedSnapshotIds: ["snap-a1", "snap-b1"],
      changedResourceIds: ["resource-a"],
      addedResourceIds: [],
      removedResourceIds: [],
      hasNewerSourceMaterial: true
    });
    expect(JSON.stringify(overview[0]?.source)).not.toContain("resource-secret");
    expect(JSON.stringify(overview[0]?.source)).not.toContain("snap-secret");
    expect(read).toBe(4);
  });
});

describe("freshness response authorisation", () => {
  it("reruns against the final authorised set when access is lost during computation", async () => {
    const overview = await service([[document], []]).overview(actor, "ws");
    expect(overview).toEqual([]);
  });

  it("fails closed when the authorised set never stabilises", async () => {
    const flapping = Array.from({ length: 12 }, (_, index) => index % 2 === 0 ? [document] : []);
    await expect(service(flapping).overview(actor, "ws")).rejects.toBeInstanceOf(AuthorisationStateChangedError);
  });

  it("fails closed when an originating provenance grant has expired", async () => {
    const expired = Date.parse(later) - 1;
    await expect(service([[document]], expired).overview(actor, "ws"))
      .rejects.toBeInstanceOf(AuthorisationStateChangedError);
  });

  it("fails closed when a source snapshot grant has expired", async () => {
    const expired = Date.parse(later) - 1;
    await expect(service([[document]], null, {
      listSnapshotsWithValidity: async () => ({ snapshots, accessRevision: 7, validUntil: expired })
    }).overview(actor, "ws")).rejects.toBeInstanceOf(AuthorisationStateChangedError);
  });
});
