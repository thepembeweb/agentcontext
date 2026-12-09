import { createPublicKey, verify } from "node:crypto";
import type { ConfluenceSourceBatch, ConfluenceSourceProjection } from "@agentcontext/contracts/confluence-source";
import { reusableSourceSnapshot, sourceSnapshotItem, sourceSyncOutcome, sourceProviderResource, confluenceSourceSnapshotId,
  type KnowledgeSource } from "@agentcontext/domain";
import type { SourceSyncCommit } from "@agentcontext/ports";
import type { z } from "zod";
import { confluenceSourceSeal } from "./confluence-source-seal-schema";
import { IamState } from "./iam-state";
import type { KnowledgeRequest, KnowledgeRows } from "./knowledge-state";
import { requireState, same } from "./knowledge-state";
import { fingerprint, type Attribution, type Row, type Scope } from "./schema";
import type { TransactionContext } from "./transaction";

type Seal = z.output<typeof confluenceSourceSeal>;
export type ConfluenceSourceFence = (tx: TransactionContext, actor: Attribution,
  projection: ConfluenceSourceProjection) => Promise<void>;

const payload = (scope: Scope, sourceId: string, seal: Omit<Seal,"signature">) =>
  Buffer.from(fingerprint(["confluence-source-acquisition-v1",scope,sourceId,seal]),"hex");

function authentic(scope: Scope, sourceId: string, record: Seal, key: string) {
  const { signature,...seal } = record;
  const publicKey = createPublicKey({ key: Buffer.from(key,"base64url"),format: "der",type: "spki" });
  return publicKey.asymmetricKeyType === "ed25519" && verify(null,payload(scope,sourceId,seal),publicKey,Buffer.from(signature,"base64url"));
}

export async function sealConfluenceSource(rows: KnowledgeRows, request: KnowledgeRequest, source: Row<"source_bindings">,
  batch: ConfluenceSourceBatch, sign: (message: Uint8Array) => string) {
  const now = request.clock.now().getTime();
  const { projection } = batch;
  requireState(source.value.type === "confluence" && source.value.connectorId === projection.binding.id && now < projection.validUntil);
  const unsigned = { projection,id: batch.acquisitionId,sourceRevision: source.revision,
    configurationDigest: fingerprint(source.value.configuration),principalId: request.actor.principalId,sessionId: request.actor.sessionId,
    iamRevision: request.iamRevision,authorityRevision: request.authorityRevision,dependencyRevision: request.dependencyRevision,
    acquiredAt: now,batchDigest: fingerprint([batch.items,batch.failures]),itemDigests: batch.items.map(fingerprint) };
  const sealed = confluenceSourceSeal.parse({ ...unsigned,signature: sign(payload(rows.scope,source.id,unsigned)) });
  const changed = await rows.tx.collection("source_bindings").updateOne({ ...rows.scope,id: source.id,revision: source.revision },
    { $set: { confluenceAcquisition: sealed } });
  requireState(changed.matchedCount);
}

export async function retainedConfluenceSourceIsAuthentic(rows: KnowledgeRows, snapshot: Row<"knowledge_snapshots">,
  source: KnowledgeSource | undefined, key?: string) {
  const { value,confluenceAcquisition: seal } = snapshot;
  const historical = (await rows.one("source_binding_versions",{ id: value.sourceId,revision: snapshot.bindingVersion }))?.value;
  if (!seal) {
    if (value.metadata.provider === "atlassian-confluence") return false;
    const ids = [source,historical].flatMap(row => row?.type === "confluence" ? [row.connectorId] : []);
    return !ids.length || !(await new IamState(rows.tx,rows.scope.organisationId).one("atlassian_connector_setups",
      { id: { $in: ids }, "data.product": "confluence", "data.ownership.workspaceId": rows.scope.workspaceId }));
  }
  const pin = seal.projection.binding;
  const setup = await new IamState(rows.tx,rows.scope.organisationId).one("atlassian_connector_setups",
    { id: pin.id,attemptId: pin.enrollmentId,"data.product": "confluence", "data.ownership.workspaceId": rows.scope.workspaceId,
      "data.accessRevision": pin.accessRevision,"data.cloudId": pin.cloudId,"data.accountId": pin.accountId,"data.progress": "operational" });
  return !!key && !!setup && historical?.type === "confluence" &&
    historical.connectorId === seal.projection.binding.id && snapshot.bindingVersion === seal.sourceRevision &&
    fingerprint(historical.configuration) === seal.configurationDigest && value.capturedAt <= new Date(seal.acquiredAt).toISOString() &&
    await confluenceSourceSnapshotId(value.sourceId,seal.id,value.externalResourceId) === value.id &&
    seal.itemDigests.includes(fingerprint(sourceSnapshotItem(value))) && authentic(rows.scope,value.sourceId,seal,key);
}

export async function validateConfluenceSourceCommit(rows: KnowledgeRows, request: KnowledgeRequest, commit: SourceSyncCommit,
  history: readonly Row<"knowledge_snapshots">[], adapter?: { key: string; fence: ConfluenceSourceFence }) {
  const { previous,confluenceAcquisition: batch } = commit;
  if (previous.type !== "confluence") { requireState(!batch); return; }
  const setup = await new IamState(rows.tx,rows.scope.organisationId).one("atlassian_connector_setups",
    { id: previous.connectorId, "data.product": "confluence", "data.ownership.workspaceId": rows.scope.workspaceId });
  const source = await rows.one("source_bindings",{ id: previous.id });
  const seal = source?.confluenceAcquisition;
  if (!setup && !batch && !seal && !history.some(row => row.confluenceAcquisition)) return;
  requireState(setup && source && seal && batch && adapter && same(source.value,previous));
  const { projection } = seal;
  const now = request.clock.now().getTime();
  requireState(batch.acquisitionId === seal.id && seal.sourceRevision === source.revision &&
    projection.binding.id === previous.connectorId && seal.configurationDigest === fingerprint(previous.configuration) &&
    seal.principalId === request.actor.principalId && seal.sessionId === request.actor.sessionId &&
    seal.iamRevision === request.iamRevision && seal.authorityRevision === request.authorityRevision &&
    seal.dependencyRevision === request.dependencyRevision && seal.acquiredAt <= now && now < projection.validUntil &&
    authentic(rows.scope,previous.id,seal,adapter.key) &&
    seal.batchDigest === fingerprint([batch.items,batch.failures]) && same(seal.itemDigests,batch.items.map(fingerprint)) &&
    new Set(batch.items.map(item => item.externalResourceId)).size === batch.items.length &&
    !commit.documents.length && !commit.notes.length);
  request.narrow(projection.validUntil);
  await adapter.fence(rows.tx,request.actor,projection);
  const resource = sourceProviderResource(previous,true);
  const historyValues = history.map(row => row.value);
  const additions = [...commit.snapshots];
  const ids: string[] = [];
  for (const item of batch.items) {
    requireState(resource && item.metadata.providerResourceId === resource.providerResourceId &&
      item.metadata.resourceId === previous.connectorId && item.metadata.cloudId === projection.binding.cloudId &&
      item.metadata.credentialVersion === String(projection.binding.accessRevision));
    const reused = reusableSourceSnapshot(historyValues,item);
    if (reused) {
      ids.push(reused.id);
    } else {
      const snapshot = additions.shift();
      const id = await confluenceSourceSnapshotId(previous.id,seal.id,item.externalResourceId);
      requireState(snapshot?.id === id && same(sourceSnapshotItem(snapshot),item) && snapshot.sourceId === previous.id &&
        snapshot.workspaceId === previous.workspaceId && snapshot.capturedAt === commit.updated.lastSyncedAt &&
        Date.parse(snapshot.capturedAt) <= seal.acquiredAt);
      ids.push(id);
    }
  }
  requireState(!additions.length && commit.updated.lastSyncedAt);
  if (!batch.failures.length) {
    const observed = new Set(batch.items.map(item => item.externalResourceId));
    requireState(previous.currentSnapshotIds.every(id => {
      const snapshot = historyValues.find(value => value.id === id);
      return !!snapshot && observed.has(snapshot.externalResourceId);
    }));
  }
  const planned = sourceSyncOutcome(previous,ids,commit.snapshots.length,batch.failures,commit.updated.lastSyncedAt);
  const { id: _jobId,...job } = commit.job ?? { id: undefined };
  requireState(same(planned.updated,commit.updated) && same(planned.job,commit.job ? job : null) &&
    commit.audit.action === "knowledge-source:sync" && commit.audit.resourceId === previous.id &&
    commit.audit.outcome === (batch.failures.length ? "failure" : "success"));
  return seal;
}
