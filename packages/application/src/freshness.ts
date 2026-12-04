import type { KnowledgeDocument, KnowledgeDocumentFreshness, KnowledgeSource, Publication, SourceSnapshot } from "@agentcontext/domain";
import type { Clock, PublicationDirectory, RefineryDirectory } from "@agentcontext/ports";
import { AuthorisationStateChangedError } from "./authorisation";
import type { KnowledgeService } from "./knowledge";
import type { SourceService } from "./sources";
import { PlatformConflictError, PlatformNotFoundError, type RequestActor } from "./workspaces";

const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;

type SnapshotAuthorisation = Awaited<ReturnType<SourceService["listSnapshotsWithValidity"]>>;
type SourceAccessCheck = {
  source: KnowledgeSource;
  snapshots: readonly SourceSnapshot[];
  accessRevision: number;
  validUntil: number | null;
};
type SourceFreshnessResult = {
  freshness: KnowledgeDocumentFreshness["source"];
  accessCheck: SourceAccessCheck | null;
};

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

function snapshotSignature(snapshots: readonly SourceSnapshot[]): string {
  return JSON.stringify(snapshots
    .map(({ id, externalResourceId, contentHash, capturedAt, metadata }) =>
      [id, externalResourceId, contentHash, capturedAt, metadata])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0]))));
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
    generationState?: (doc: KnowledgeDocument) => Promise<NonNullable<KnowledgeDocumentFreshness["retrievalGenerations"]>>;
    refinery: RefineryDirectory;
    sources: Pick<SourceService, "getSource" | "listSnapshotsWithValidity">;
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
    const sourceChecks: SourceAccessCheck[] = [];
    for (const document of initial.documents) {
      const publication = publishedPublication(publications.filter((item) => item.workspaceId === workspaceId), document);
      const publishedAt = publication?.publishedAt ?? null;
      const reviewIntervalDays = intervals.get(document.collectionId) ?? null;
      const reviewDueAt = publishedAt !== null && reviewIntervalDays !== null
        ? new Date(Date.parse(publishedAt) + reviewIntervalDays * DAY_MILLISECONDS).toISOString()
        : null;
      const source = await this.sourceFreshness(actor, workspaceId, document, sessions);
      if (!source) return null;
      if (source.accessCheck) sourceChecks.push(source.accessCheck);
      overview.push({
        documentId: document.id,
        ...(this.deps.generationState && { retrievalGenerations: await this.deps.generationState(document) }),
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
        source: source.freshness
      });
    }
    const sourceValidityDeadlines: number[] = [];
    for (const check of sourceChecks) {
      let currentSource: KnowledgeSource;
      let currentSnapshots: SnapshotAuthorisation;
      try {
        currentSource = await this.deps.sources.getSource(actor, workspaceId, check.source.id);
        currentSnapshots = await this.deps.sources.listSnapshotsWithValidity(actor, workspaceId, check.source.id);
      } catch (error) {
        if (error instanceof PlatformNotFoundError || error instanceof PlatformConflictError) return null;
        throw error;
      }
      if (JSON.stringify(currentSource) !== JSON.stringify(check.source) ||
          currentSnapshots.accessRevision !== check.accessRevision ||
          snapshotSignature(currentSnapshots.snapshots) !== snapshotSignature(check.snapshots)) {
        return null;
      }
      if (currentSnapshots.validUntil !== null) sourceValidityDeadlines.push(currentSnapshots.validUntil);
    }
    // Revalidate protected document and source metadata after the asynchronous reads above: the
    // access revision, authorised document set, source snapshots and all applicable grant deadlines.
    const final = await this.deps.knowledge.retrievalSnapshot(actor, workspaceId);
    const after = this.deps.clock.now().getTime();
    if (final.accessRevision !== initial.accessRevision ||
        this.signature(final.documents) !== this.signature(initial.documents) ||
        (initial.validUntil !== null && initial.validUntil <= after) ||
        (final.validUntil !== null && final.validUntil <= after) ||
        sourceChecks.some((check) => check.accessRevision !== initial.accessRevision ||
          (check.validUntil !== null && check.validUntil <= after)) ||
        sourceValidityDeadlines.some((deadline) => deadline <= after)) {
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

  private async sourceFreshness(actor: RequestActor, workspaceId: string, document: KnowledgeDocument,
    sessions: ReadonlyMap<string, { session: { sourceSnapshotIds: string[] } }>):
    Promise<SourceFreshnessResult | null> {
    if (!document.refinerySource) return { freshness: null, accessCheck: null };
    let source: KnowledgeSource;
    let snapshotAccess: SnapshotAuthorisation;
    try {
      source = await this.deps.sources.getSource(actor, workspaceId, document.refinerySource.sourceId);
      snapshotAccess = await this.deps.sources.listSnapshotsWithValidity(actor, workspaceId, source.id);
    } catch (error) {
      if (error instanceof PlatformNotFoundError) return { freshness: null, accessCheck: null };
      if (error instanceof PlatformConflictError) return null;
      throw error;
    }
    if (snapshotAccess.validUntil !== null && snapshotAccess.validUntil <= this.deps.clock.now().getTime()) return null;
    const snapshots = snapshotAccess.snapshots;
    const snapshotsById = new Map(snapshots.map((snapshot) => [snapshot.id, snapshot] as const));
    const referencedSnapshotIds = document.publishedRevisionId !== null
      ? sessions.get(document.refinerySource.sessionId)?.session.sourceSnapshotIds ?? []
      : [];
    const publishedSnapshotIds = referencedSnapshotIds.filter((id) => snapshotsById.has(id));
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
      freshness: {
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
      },
      accessCheck: {
        source,
        snapshots,
        accessRevision: snapshotAccess.accessRevision,
        validUntil: snapshotAccess.validUntil
      }
    };
  }
}
