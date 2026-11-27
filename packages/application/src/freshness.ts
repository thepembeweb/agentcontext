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

/**
 * Deterministic, source-aware freshness over the actor's authorised documents. It compares the
 * latest locally synchronised source snapshot with the snapshots the published revision was
 * refined from; no live external polling occurs and all timestamps come from the injected clock.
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
    const snapshot = await this.deps.knowledge.retrievalSnapshot(actor, workspaceId);
    const collections = await this.deps.knowledge.listCollections(actor, workspaceId);
    const [publications, records] = await Promise.all([
      this.deps.publications.listAllPublications(workspaceId),
      this.deps.refinery.list(workspaceId)
    ]);
    const finalRevision = await this.deps.knowledge.currentAccessRevision(actor, workspaceId);
    if (finalRevision !== snapshot.accessRevision) throw new AuthorisationStateChangedError();
    const sessions = new Map(records.filter((record) => record.session.workspaceId === workspaceId)
      .map((record) => [record.session.id, record] as const));
    const intervals = new Map(collections.map((collection) => [collection.id, collection.reviewIntervalDays] as const));
    const now = this.deps.clock.now();
    const overview: KnowledgeDocumentFreshness[] = [];
    for (const document of snapshot.documents) {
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
    return overview;
  }

  private async sourceFreshness(workspaceId: string, document: KnowledgeDocument,
    sessions: ReadonlyMap<string, { session: { sourceSnapshotIds: string[] } }>):
    Promise<KnowledgeDocumentFreshness["source"]> {
    if (!document.refinerySource) return null;
    // Provenance authorisation already admitted this document, so its originating source metadata
    // is visible to the actor through the same chain used for retrieval.
    const source = await this.deps.sources.findSource(workspaceId, document.refinerySource.sourceId);
    if (!source) return null;
    const snapshots = await this.deps.sources.listSnapshots(workspaceId, source.id);
    const publishedSnapshotIds = document.publishedRevisionId !== null
      ? [...(sessions.get(document.refinerySource.sessionId)?.session.sourceSnapshotIds ?? [])]
      : [];
    const publishedHashes = new Set(snapshots
      .filter((item) => publishedSnapshotIds.includes(item.id))
      .map((item) => item.contentHash));
    const latest = latestSnapshot(snapshots);
    return {
      sourceId: source.id,
      lastSuccessfulSyncAt: source.lastSuccessfulSyncAt,
      latestSnapshotId: latest?.id ?? null,
      latestSnapshotCapturedAt: latest?.capturedAt ?? null,
      publishedSnapshotIds,
      hasNewerSourceMaterial: latest !== null && publishedSnapshotIds.length > 0 &&
        !publishedHashes.has(latest.contentHash)
    };
  }
}
