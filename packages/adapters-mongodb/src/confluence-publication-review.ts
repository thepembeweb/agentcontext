import { defaultConnectorRestrictions, permitsCredential, sourceProviderResource,
  type KnowledgeSource, type PublicationReview } from "@agentcontext/domain";
import type { ConfluencePublicationReviews, ConfluenceReviewAuthorization, ConfluenceReviewContext,
  ConfluenceReviewEntitlement, ConfluenceReviewMaterial } from "@agentcontext/ports";
import type { ConfluenceSourceProjection } from "@agentcontext/contracts/confluence-source";
import { MongoAtlassianGrantRegistry } from "./atlassian-grants";
import { MongoAtlassianRefresh } from "./atlassian-refresh";
import { atlassianReservation, atlassianSetupBinding } from "./atlassian-setup-schema";
import { retainedConfluenceSourceIsAuthentic } from "./confluence-source-seal";
import { fail, PersistenceError } from "./errors";
import { IamState } from "./iam-state";
import { digestText, KnowledgeRequest, KnowledgeRows, requireState, same } from "./knowledge-state";
import { decode, fingerprint } from "./schema";
import type { TransactionContext } from "./transaction";

type EntitlementQuery = Pick<KnowledgeRows["scope"], "organisationId" | "workspaceId"> & {
  reviewId: string; binding: string; reviewerId: string; purpose: "publication-review";
};

/** Controlled host adapter. The fixture must fence evidence withdrawal in this transaction.
 * Production has no entitlement adapter pending independently verified upstream freshness.
 */
export type SyntheticConfluenceReviewEntitlements = (
  tx: TransactionContext, query: Readonly<EntitlementQuery>
) => Promise<ConfluenceReviewEntitlement | null>;

export class MongoConfluencePublicationReviews implements ConfluencePublicationReviews {
  constructor(private readonly request: KnowledgeRequest, private readonly key?: string,
    private readonly syntheticEntitlements?: SyntheticConfluenceReviewEntitlements) {}

  inspect(workspaceId: string, review: PublicationReview) {
    return this.request.read(workspaceId, rows => this.context(rows, review));
  }

  entitlement(workspaceId: string, review: PublicationReview, binding: string, reviewerId: string) {
    return this.request.read(workspaceId, rows => this.evidence(rows, review.id, binding, reviewerId));
  }

  async confirm(workspaceId: string, review: PublicationReview, authorizationId: string, validUntil: number | null) {
    requireState(workspaceId === this.request.scope.workspaceId);
    this.request.narrow(validUntil);
    const check = async (rows: KnowledgeRows) => {
      try { await this.assertCurrent(rows, review, authorizationId); }
      catch (error) {
        if (error instanceof PersistenceError && error.code === "conflict") fail("not_found");
        throw error;
      }
    };
    await this.request.retrievalTransaction("confluence-publication-review-disclosure", check);
    this.request.requireAtDisclosure(check);
  }

  change(input: Parameters<ConfluencePublicationReviews["change"]>[0]) {
    return this.request.commit("confluence-publication-review-authorization", input, [input.audit], input.proof, "updated", async (rows, command) => {
      const { review, document, previous, next } = command;
      const row = await rows.one("knowledge_reviews", { id: review.id, "value.version": review.version });
      const saved = await rows.one("knowledge_documents", { id: document.id });
      requireState(row && saved && same(saved.value, document) && same(row.authorization ?? null, previous) &&
        document.currentDraftRevisionId === review.revisionId && review.version < Number.MAX_SAFE_INTEGER);
      if (next.revokedAt) {
        requireState(previous && !previous.revokedAt && same(next, { ...previous, revokedAt: next.revokedAt }) &&
          (review.status === "awaiting-review" || review.status === "approved"));
      } else {
        requireState(review.status === "awaiting-review" && next.issuerId === this.request.actor.principalId &&
          next.reviewerId !== review.authorId && (!previous || previous.revokedAt || Date.parse(previous.expiresAt) <= this.now()));
        await this.verify(rows, review, next);
      }
      await rows.replace("knowledge_reviews", row.id, row.revision, {
        value: { ...row.value, version: review.version + 1 }, authorization: next
      });
    });
  }

  async assertCurrent(rows: KnowledgeRows, review: PublicationReview, authorizationId: string) {
    const row = await rows.one("knowledge_reviews", { id: review.id, "value.version": review.version });
    requireState(row?.authorization?.id === authorizationId);
    await this.verify(rows, review, row.authorization);
  }

  private async verify(rows: KnowledgeRows, review: PublicationReview, authorization: ConfluenceReviewAuthorization) {
    const material = (await this.context(rows, review, true))?.material;
    const now = this.now();
    requireState(material?.binding === authorization.binding && authorization.reviewerId !== review.authorId &&
      !authorization.revokedAt && Date.parse(authorization.issuedAt) <= now && now < Date.parse(authorization.expiresAt));
    const evidence = await this.evidence(rows, review.id, material.binding, authorization.reviewerId);
    requireState(evidence?.id === authorization.entitlementId && evidence.version === authorization.entitlementVersion);
    const deadline = Math.min(evidence.validUntil, material.validUntil, Date.parse(authorization.expiresAt));
    requireState(this.now() < deadline);
    this.request.narrow(deadline);
  }

  private now() { return this.request.clock.now().getTime(); }

  private async evidence(rows: KnowledgeRows, reviewId: string, binding: string, reviewerId: string) {
    const evidence = await this.syntheticEntitlements?.(rows.tx, { ...rows.scope, reviewId, binding, reviewerId, purpose: "publication-review" });
    return evidence && typeof evidence.id === "string" && evidence.id.length > 0 && evidence.id.length <= 128 &&
      Number.isSafeInteger(evidence.version) && evidence.version > 0 && Number.isSafeInteger(evidence.validUntil) &&
      this.now() < evidence.validUntil ? evidence : null;
  }

  private async context(rows: KnowledgeRows, review: PublicationReview, fence = false): Promise<ConfluenceReviewContext | null> {
    const row = await rows.one("knowledge_reviews", { id: review.id, "value.version": review.version });
    const document = (await rows.one("knowledge_documents", { id: review.documentId }))?.value;
    if (!row || !document?.refinerySource) return null;
    const ref = document.refinerySource;
    const source = (await rows.one("source_bindings", { id: ref.sourceId }))?.value;
    const refinery = (await rows.one("knowledge_refineries", { id: ref.sessionId }))?.value;
    const job = refinery && await rows.one("knowledge_jobs", { id: refinery.ingestionJobId });
    const origin = job && (await rows.one("source_binding_versions", { id: ref.sourceId, revision: job.bindingVersion }))?.value;
    const state = new IamState(rows.tx, rows.scope.organisationId);
    const historical = await rows.list("knowledge_snapshots", { "value.sourceId": ref.sourceId,
      id: { $in: job?.value.snapshotIds ?? [] } });
    const protectedSnapshots = historical.some(item => item.confluenceAcquisition || item.value.metadata.provider === "atlassian-confluence");
    const sourceIds = [origin, source].flatMap(item => item?.type === "confluence" ? [item.connectorId] : []);
    const setup = sourceIds.length ? await state.one("atlassian_connector_setups", { id: { $in: sourceIds },
      "data.product": "confluence", "data.ownership.workspaceId": rows.scope.workspaceId }) : null;
    if (!protectedSnapshots && !setup && !row.authorization) return null;
    const result: ConfluenceReviewContext = { document, authorization: row.authorization ?? null, material: null };
    if (!this.syntheticEntitlements || !this.key || !setup || source?.type !== "confluence" || origin?.type !== "confluence" ||
      source.connectorId !== setup.id || origin.connectorId !== setup.id || document.sourceNote ||
      document.currentDraftRevisionId !== review.revisionId || document.status === "archived" ||
      document.organisationId !== rows.scope.organisationId || document.workspaceId !== rows.scope.workspaceId ||
      row.value.documentId !== document.id || row.value.authorId !== review.authorId || row.value.revisionId !== review.revisionId ||
      refinery?.session.status !== "completed" || job?.value.status !== "completed" || job.value.sourceId !== ref.sourceId ||
      !same(refinery.session.sourceSnapshotIds, job.value.snapshotIds) || !historical.length ||
      historical.length !== job.value.snapshotIds.length || new Set(job.value.snapshotIds).size !== historical.length) return result;
    const parent = await rows.one("knowledge_collections", { id: document.collectionId });
    const revision = (await rows.one("knowledge_revisions", { id: review.revisionId, "value.documentId": document.id }))?.value;
    if (parent?.value.status !== "active" || revision?.createdBy !== review.authorId || revision.contentHash !== digestText(revision.markdown) ||
      revision.provenance.some(entry => entry.type === "source" && !job.value.snapshotIds.includes(entry.referenceId))) return result;
    const mode = await rows.one("workspace_modes", { status: "active", mode: "independent" });
    const organisation = await state.organisation();
    const { data } = setup;
    if (!mode || !organisation || data.progress !== "operational" || data.selection?.product !== "confluence" ||
      !permitsCredential(organisation.connectorPolicy, "confluence", data.authentication, true) ||
      !selected(data.selection.selection, source) || !selected(data.selection.selection, origin)) return result;
    const firstPin = historical[0]?.confluenceAcquisition?.projection.binding;
    const attempt = setup.attemptId && await state.one("atlassian_oauth_attempts", { id: setup.attemptId });
    const reservation = attempt && atlassianReservation(attempt);
    if (!firstPin || !attempt || attempt.status !== "stored" || !attempt.grant || !reservation ||
      reservation.generation !== firstPin.grantGeneration || reservation.grantKey !== setup.grantKey ||
      !same(attempt.binding, atlassianSetupBinding(setup, attempt.id)) || attempt.configurationPin !== setup.configurationPin) return result;
    const keys = { credentialId: firstPin.credentialId };
    const credential = await state.one("connector_credentials", keys);
    if (!credential?.activeVersion || !credential.operationalAtlassian || credential.revokedAt !== null || credential.cleanup !== "none" ||
      !same(credential.binding, attempt.binding)) return result;
    const version = await state.one("connector_credential_versions", { ...keys, "ref.versionId": credential.activeVersion });
    const operation = version && await state.one("connector_credential_operations", { ...keys, operationId: version.operationId });
    if (!version || !operation || operation.state !== "activated" || !same(operation.ref, version.ref) ||
      version.ref.store !== attempt.grant.ref.store || operation.command.expectedRevision + 1 !== credential.revision ||
      operation.command.expiresAt !== version.expiresAt) return result;
    const grants = new MongoAtlassianGrantRegistry(this.request.runtime);
    const registry = setup.registryDatabase;
    const rawApplication = await rows.tx.collection("atlassian_application_revisions", registry).findOne({
      id: setup.configurationId, revision: data.configurationRevision
    });
    if (!rawApplication || !await grants.held(rows.tx, reservation, registry)) return result;
    const { id, revision: configurationRevision, pin: applicationPin } = decode("atlassian_application_revisions", rawApplication);
    const refresh = new MongoAtlassianRefresh(registry, grants, this.request.clock, {
      id, revision: configurationRevision, pin: applicationPin
    });
    const rotation = await refresh.current(rows.tx, reservation.generation, version.ref);
    if (rotation && rotation.outcome.phase !== "claimed") return result;
    if (fence) await refresh.authorize(rows.tx, reservation);
    const rules = organisation.connectorPolicy.restrictions ?? defaultConnectorRestrictions;
    const deadline = Math.min(version.expiresAt ?? Infinity, credential.createdAt + rules.maxPersonalLifetimeMs);
    const pins = [];
    for (const id of job.value.snapshotIds) {
      const item = historical.find(item => item.id === id);
      if (!item?.confluenceAcquisition || item.githubAcquisition) return result;
      const seal = item.confluenceAcquisition, { binding, selection } = seal.projection;
      const saved = (await rows.one("source_binding_versions", { id: ref.sourceId, revision: item.bindingVersion }))?.value;
      if (!await retainedConfluenceSourceIsAuthentic(rows, item, source, saved, this.key) ||
        !same(selection, data.selection.selection) || binding.id !== setup.id || binding.configurationRevision !== data.configurationRevision ||
        seal.projection.ownerId !== data.ownerId || !saved || saved.type !== "confluence" || !selected(selection, saved) ||
        item.value.contentHash !== digestText(item.value.content) || item.value.metadata.cloudId !== binding.cloudId) return result;
      if (binding.credentialId !== firstPin.credentialId || binding.grantGeneration !== reservation.generation) return result;
      pins.push([item.id, item.bindingVersion, item.value.externalRevision, item.value.contentHash, seal.signature]);
    }
    if (!(this.now() < deadline)) return result;
    const material: ConfluenceReviewMaterial = { binding: fingerprint([rows.scope, review.id, document.id, document.collectionId,
      ref, job.id, job.bindingVersion, revision.id, revision.createdBy, revision.contentHash, setup.id, pins]),
      connectorId: setup.id, sourceId: source.id, revision, validUntil: deadline };
    return { ...result, material };
  }
}

function selected(selection: ConfluenceSourceProjection["selection"], source: KnowledgeSource) {
  const resource = sourceProviderResource(source, true);
  if (!resource) return false;
  if (selection.kind === "spaces") return resource.kind === "space" && selection.spaceIds.includes(resource.providerResourceId);
  return resource.kind === selection.kind && resource.providerResourceId === (selection.kind === "page-tree" ? "tree:" : "") + selection.pageId;
}
