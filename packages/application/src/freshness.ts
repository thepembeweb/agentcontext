import type { KnowledgeDocument, KnowledgeDocumentFreshness, Publication, SourceSnapshot } from "@agentcontext/domain";
import type { Clock, PublicationDirectory, RefineryDirectory, SourceDirectory } from "@agentcontext/ports";
import { AuthorisationStateChangedError } from "./authorisation";
import type { KnowledgeService } from "./knowledge";
import type { RequestActor } from "./workspaces";

const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;

function latestSnapshot(snapshots: readonly SourceSnapshot[]): SourceSnapshot | null {
  return snapshots.reduce<SourceSnapshot | null>((latest, candidate) =>
    !latest || candidate.capturedAt > latest.capturedAt ||
    (candidate.capturedAt === latest.capturedAt && candidate.id > latest.id) ? candidate : latest, null);
}

function publishedPublication(publications: readonly Publication[], document: KnowledgeDocument): Publication | null {
  if (document.publishedRevisionId === null) return null;
  return publications
    .filter((item) => item.documentId === document.id && item.revisionId === document.publishedRevisionId &&
      item.status !== "archived")
    .reduce<Publication | null>((latest, candidate) =>
      !latest || candidate.publishedAt > latest.publishedAt ? candidate : latest, null);
}

function byResource(snapshots: ReadonlyMap<string, SourceSnapshot>,
  snapshotIds: readonly string[]): Map<string, SourceSnapshot> {
  return new Map(snapshotIds.flatMap((id) => {
    const snapshot = snapshots.get(id);
    return snapshot ? [[snapshot.externalResourceId, snapshot] as const] : [];
  }));
}

/**
 * Deterministic, source-aware freshness over the actor's authorised documents. It compares the
 * last successfully synchronised snapshot of each stable source resource with the snapshots the
 * published revision was refined from; no live external polling occurs and all timestamps come
 * from the injected clock. The full response is revalidated against the current authorisation
 * state after the asynchronous computation and fails closed when eligibility changed.
 */
export class KnowledgeFreshnessService {
  constructor(private readonly deps: {
    knowledge: KnowledgeService;
    publications: PublicationDirectory;
    refinery: RefineryDirectory;
    sources: SourceDirectory;
    clock: Clock;
  }) {}

  async overview(actor: RequestActor, workspaceId: string): Promise<KnowledgeDocumentFreshness[]> {
    // Grant expiry and revoked access change eligibility without warning mid-computation; rerun a
    // bounded number of times against the final state before failing closed.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const overview = await this.compute(actor, workspaceId);
        if (overview) return overview;
      } catch (error) {
        if (!(error instanceof AuthorisationStateChangedError)) throw error;
      }
    }
    throw new AuthorisationStateChangedError();
  }

  private async compute(actor: RequestActor, workspaceId: string): Promise<KnowledgeDocumentFreshness[] | null> {
    const initial = await this.deps.knowledge.retrievalSnapshot(actor, workspaceId);
    const collections = await this.deps.knowledge.listCollections(actor, workspaceId);
    const [publications, records] = await Promise.all([
      this.deps.publications.listAllPublications(workspaceId),
      this.deps.refinery.list(workspaceId)
    ]);
    const sessions = new Map(records.filter((record) => record.session.workspaceId === workspaceId)
      .map((record) => [record.session.id, record] as const));
    const intervals = new Map(collections.map((collection) => [collection.id, collection.reviewIntervalDays] as const));
    const now = this.deps.clock.now();
    const overview: KnowledgeDocumentFreshness[] = [];
    for (const document of initial.documents) {
      const publication = publishedPublication(publications.filter((item) => item.workspaceId === workspaceId), document);
      const publishedAt = publication?.publishedAt ?? null;
      const reviewIntervalDays = intervals.get(document.collectionId) ?? null;
      const reviewDueAt = publishedAt !== null && reviewIntervalDays !== null
        ? new Date(Date.parse(publishedAt) + reviewIntervalDays * DAY_MILLISECONDS).toISOString()
        : null;
      overview.push({
        documentId: document.id,
        title: document.title,
        status: document.status,
        publishedRevisionId: document.publishedRevisionId,
        searchableRevisionId: document.searchableRevisionId,
        publishedAt,
        indexingStatus: publication?.indexingStatus ?? null,
        hasUnpublishedDraft: document.currentDraftRevisionId !== null &&
          document.currentDraftRevisionId !== document.publishedRevisionId,
        reviewIntervalDays,
        reviewDueAt,
        reviewOverdue: reviewDueAt !== null && now.toISOString() >= reviewDueAt,
        source: await this.sourceFreshness(workspaceId, document, sessions)
      });
    }
    // Revalidate protected document and source metadata after the asynchronous reads above: the
    // access revision, the authorised document set (which re-evaluates grant expiry and the full
    // source provenance chain for newly acquired snapshots) and any provenance grant deadline.
    const final = await this.deps.knowledge.retrievalSnapshot(actor, workspaceId);
    const after = this.deps.clock.now().getTime();
    if (final.accessRevision !== initial.accessRevision ||
        this.signature(final.documents) !== this.signature(initial.documents) ||
        (initial.validUntil !== null && initial.validUntil <= after) ||
        (final.validUntil !== null && final.validUntil <= after)) {
      return null;
    }
    return overview;
  }

  private signature(documents: readonly KnowledgeDocument[]): string {
    return JSON.stringify(documents
      .map((document) => [document.id, document.collectionId, document.status, document.archivedAt,
        document.currentDraftRevisionId, document.publishedRevisionId, document.searchableRevisionId,
        document.refinerySource?.sourceId ?? null, document.refinerySource?.sessionId ?? null])
      .sort((left, right) => String(left[0]).localeCompare(String(right[0]))));
  }

  private async sourceFreshness(workspaceId: string, document: KnowledgeDocument,
    sessions: ReadonlyMap<string, { session: { sourceSnapshotIds: string[] } }>):
    Promise<KnowledgeDocumentFreshness["source"]> {
    if (!document.refinerySource) return null;
    // Provenance authorisation already admitted this document, so its originating source metadata
    // is visible to the actor through the same chain used for retrieval; the final revalidation in
    // compute() fails closed if that chain changes while this runs.
    const source = await this.deps.sources.findSource(workspaceId, document.refinerySource.sourceId);
    if (!source) return null;
    const snapshots = await this.deps.sources.listSnapshots(workspaceId, source.id);
    const snapshotsById = new Map(snapshots.map((snapshot) => [snapshot.id, snapshot] as const));
    const publishedSnapshotIds = document.publishedRevisionId !== null
      ? [...(sessions.get(document.refinerySource.sessionId)?.session.sourceSnapshotIds ?? [])]
      : [];
    // Compare by stable resource identifier: each resource's snapshot at the last successful
    // synchronisation against the snapshot the published revision was refined from.
    const published = byResource(snapshotsById, publishedSnapshotIds);
    const current = byResource(snapshotsById, source.currentSnapshotIds);
    const changedResourceIds = [...current].filter(([resourceId, snapshot]) => {
      const basis = published.get(resourceId);
      return basis !== undefined && basis.contentHash !== snapshot.contentHash;
    }).map(([resourceId]) => resourceId).sort();
    const addedResourceIds = [...current.keys()].filter((resourceId) => !published.has(resourceId)).sort();
    const removedResourceIds = [...published.keys()].filter((resourceId) => !current.has(resourceId)).sort();
    const latest = latestSnapshot(snapshots);
    return {
      sourceId: source.id,
      lastSuccessfulSyncAt: source.lastSuccessfulSyncAt,
      latestSnapshotId: latest?.id ?? null,
      latestSnapshotCapturedAt: latest?.capturedAt ?? null,
      publishedSnapshotIds,
      changedResourceIds,
      addedResourceIds,
      removedResourceIds,
      hasNewerSourceMaterial: publishedSnapshotIds.length > 0 && source.lastSuccessfulSyncAt !== null &&
        (changedResourceIds.length > 0 || addedResourceIds.length > 0 || removedResourceIds.length > 0)
    };
  }
}
