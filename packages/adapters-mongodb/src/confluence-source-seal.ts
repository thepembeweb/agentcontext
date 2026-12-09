import { createPublicKey, verify } from "node:crypto";
import { confluenceAcquisitionLimits, type ConfluenceSourceBatch, type ConfluenceSourceProjection } from "@agentcontext/contracts/confluence-source";
import { reusableSourceSnapshot, sourceSnapshotItem, confluenceSourceSyncOutcome, sourceProviderResource, confluenceSourceSnapshotId,
  type KnowledgeSource, type ConfluenceAcquisition, type SourceSnapshot } from "@agentcontext/domain";
import type { SourceSyncCommit } from "@agentcontext/ports";
import type { z } from "zod";
import { confluenceSourceCheckpoint, confluenceSourceSeal } from "./confluence-source-seal-schema";
import { IamState } from "./iam-state";
import type { KnowledgeRequest, KnowledgeRows } from "./knowledge-state";
import { requireState, same } from "./knowledge-state";
import { fingerprint, type Attribution, type Row, type Scope } from "./schema";
import type { TransactionContext } from "./transaction";

type Seal = z.output<typeof confluenceSourceSeal>;
type Checkpoint = z.output<typeof confluenceSourceCheckpoint>;
type Sign = (message: Uint8Array) => string;
export type ConfluenceSourceFence = (tx: TransactionContext, actor: Attribution,
  projection: ConfluenceSourceProjection) => Promise<void>;

const payload = (scope: Scope, sourceId: string, seal: Omit<Seal,"signature">) =>
  Buffer.from(fingerprint(["confluence-source-acquisition-v1",scope,sourceId,seal]),"hex");

function signed(message: Uint8Array, signature: string, key: string) {
  const publicKey = createPublicKey({ key: Buffer.from(key,"base64url"),format: "der",type: "spki" });
  return publicKey.asymmetricKeyType === "ed25519" && verify(null,message,publicKey,Buffer.from(signature,"base64url"));
}

function authentic(scope: Scope, sourceId: string, { signature,...seal }: Seal, key: string) {
  return signed(payload(scope,sourceId,seal),signature,key);
}

const checkpointPayload = (scope: Scope, sourceId: string, checkpoint: Omit<Checkpoint,"signature">) =>
  Buffer.from(fingerprint(["confluence-source-checkpoint-v1",scope,sourceId,checkpoint]),"hex");

function checkpointAuthentic(scope: Scope, sourceId: string, { signature,...checkpoint }: Checkpoint, key: string) {
  return signed(checkpointPayload(scope,sourceId,checkpoint),signature,key);
}

function checkpointContext(request: KnowledgeRequest, source: Row<"source_bindings">, projection: ConfluenceSourceProjection) {
  const { credentialVersion: _currentRefreshVersion,...enrollment } = projection.binding;
  const { principalId,sessionId } = request.actor;
  return fingerprint([enrollment,projection.profile,projection.selection,source.value.configuration,principalId,sessionId,
    request.iamRevision,request.authorityRevision]);
}

export function resumeConfluenceSource(source: Row<"source_bindings">, request: KnowledgeRequest,
  projection: ConfluenceSourceProjection, key: string) {
  const checkpoint = source.confluenceCheckpoint;
  if (!checkpoint) return undefined;
  requireState(source.value.syncStatus === "syncing" && checkpointAuthentic(request.scope,source.id,checkpoint,key) && checkpoint.sourceRevision === source.revision);
  if (checkpoint.expiresAt <= request.clock.now().getTime() ||
      checkpoint.context !== checkpointContext(request,source,projection)) return undefined;
  return checkpoint;
}

const batchDigest = ({ items,failures,priorSnapshotIds,remaining }: ConfluenceAcquisition) =>
  fingerprint([items,failures,priorSnapshotIds,remaining]);

async function nextCheckpoint(rows: KnowledgeRows, request: KnowledgeRequest, source: Row<"source_bindings">,
  batch: ConfluenceSourceBatch, inventory: string, key: string, sign: Sign) {
  const existing = await rows.list("knowledge_snapshots",{ "value.sourceId": source.id,
    "value.externalResourceId": { $in: batch.items.map(item => item.externalResourceId) } });
  const history: SourceSnapshot[] = [];
  for (const snapshot of existing.sort((left,right) => left.ordinal - right.ordinal)) {
    const saved = await rows.one("source_binding_versions",{ id: source.id,revision: snapshot.bindingVersion });
    if (!snapshot.githubAcquisition && await retainedConfluenceSourceIsAuthentic(rows,snapshot,source.value,saved?.value,key)) {
      history.push(snapshot.value);
    }
  }
  const ids = await Promise.all(batch.items.map(async item => reusableSourceSnapshot(history,item)?.id ??
    confluenceSourceSnapshotId(source.id,batch.acquisitionId,item.externalResourceId)));
  const snapshotIds = [...batch.priorSnapshotIds,...ids];
  const unsigned = { generation: batch.priorSnapshotIds.length ? source.confluenceCheckpoint!.generation : batch.acquisitionId,
    sourceRevision: source.revision + 1, context: checkpointContext(request,source,batch.projection), inventory,
    total: snapshotIds.length + batch.remaining, snapshotIds, expiresAt: request.clock.now().getTime() + confluenceAcquisitionLimits.idleMS };
  return confluenceSourceCheckpoint.parse({ ...unsigned,signature: sign(checkpointPayload(rows.scope,source.id,unsigned)) });
}

export async function sealConfluenceSource(rows: KnowledgeRows, request: KnowledgeRequest, source: Row<"source_bindings">,
  batch: ConfluenceSourceBatch, key: string, sign: Sign, inventory?: string) {
  const now = request.clock.now().getTime();
  const { projection } = batch;
  requireState(source.value.type === "confluence" && source.value.connectorId === projection.binding.id && now < projection.validUntil);
  const unsigned = { projection,id: batch.acquisitionId,sourceRevision: source.revision,
    configurationDigest: fingerprint(source.value.configuration),principalId: request.actor.principalId,sessionId: request.actor.sessionId,
    iamRevision: request.iamRevision,authorityRevision: request.authorityRevision,dependencyRevision: request.dependencyRevision,
    acquiredAt: now,batchDigest: batchDigest(batch),itemDigests: batch.items.map(fingerprint) };
  const sealed = confluenceSourceSeal.parse({ ...unsigned,signature: sign(payload(rows.scope,source.id,unsigned)) });
  requireState(batch.remaining === 0 || inventory && !batch.failures.length && batch.items.length);
  const checkpoint = batch.remaining && inventory ? await nextCheckpoint(rows,request,source,batch,inventory,key,sign) : undefined;
  const changed = await rows.tx.collection("source_bindings").updateOne({ ...rows.scope,id: source.id,revision: source.revision },
    checkpoint ? { $set: { confluenceAcquisition: sealed,confluenceNextCheckpoint: checkpoint } } :
      { $set: { confluenceAcquisition: sealed },$unset: { confluenceNextCheckpoint: "" } });
  requireState(changed.matchedCount);
}

export async function retainedConfluenceSourceIsAuthentic(rows: KnowledgeRows, snapshot: Row<"knowledge_snapshots">,
  source: KnowledgeSource | undefined, historical: KnowledgeSource | undefined, key?: string) {
  const { value,confluenceAcquisition: seal } = snapshot;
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
    seal.batchDigest === batchDigest(batch) && same(seal.itemDigests,batch.items.map(fingerprint)) &&
    new Set(batch.items.map(item => item.externalResourceId)).size === batch.items.length &&
    !commit.documents.length && !commit.notes.length);
  request.narrow(projection.validUntil);
  await adapter.fence(rows.tx,request.actor,projection);
  const resource = sourceProviderResource(previous,true);
  const historyValues = history.map(row => row.value);
  const additions = [...commit.snapshots];
  if (batch.priorSnapshotIds.length) {
    const prior = resumeConfluenceSource(source,request,projection,adapter.key);
    requireState(prior && same(prior.snapshotIds,batch.priorSnapshotIds) &&
      prior.total === prior.snapshotIds.length + batch.items.length + batch.remaining);
  }
  const ids = [...batch.priorSnapshotIds];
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
  requireState(!additions.length && commit.updated.lastSyncedAt && new Set(ids).size === ids.length);
  const byId = new Map(historyValues.map(value => [value.id,value]));
  requireState(batch.priorSnapshotIds.every(id => byId.has(id)));
  const checkpoint = source.confluenceNextCheckpoint;
  if (batch.remaining) {
    requireState(!batch.failures.length && batch.items.length && checkpoint &&
      checkpointAuthentic(rows.scope,source.id,checkpoint,adapter.key) && checkpoint.sourceRevision === source.revision + 1 &&
      checkpoint.expiresAt > now && checkpoint.context === checkpointContext(request,source,projection) &&
      checkpoint.total === ids.length + batch.remaining && same(checkpoint.snapshotIds,ids));
    if (batch.priorSnapshotIds.length) requireState(checkpoint.inventory === source.confluenceCheckpoint!.inventory &&
      checkpoint.generation === source.confluenceCheckpoint!.generation);
  } else {
    requireState(!checkpoint);
  }
  if (!batch.failures.length && !batch.remaining) {
    const observed = new Set([...batch.items.map(item => item.externalResourceId),
      ...batch.priorSnapshotIds.map(id => byId.get(id)!.externalResourceId)]);
    requireState(previous.currentSnapshotIds.every(id => {
      const snapshot = historyValues.find(value => value.id === id);
      return !!snapshot && observed.has(snapshot.externalResourceId);
    }));
  }
  const planned = confluenceSourceSyncOutcome(previous,ids,batch,commit.updated.lastSyncedAt);
  const { id: _jobId,...job } = commit.job ?? { id: undefined };
  requireState(same(planned.updated,commit.updated) && same(planned.job,commit.job ? job : null) &&
    commit.audit.action === "knowledge-source:sync" && commit.audit.resourceId === previous.id &&
    commit.audit.outcome === (batch.failures.length ? "failure" : "success"));
  return { seal,checkpoint };
}
