import { createPublicKey, verify } from "node:crypto";
import { githubSnapshotLimits, type githubSourceBatch } from "@agentcontext/contracts/github-reads";
import type { GitHubConnection } from "@agentcontext/contracts/github-setup";
import { githubSourceSnapshotId, reusableSourceSnapshot, sourceSnapshotItem, sourceSyncOutcome, type KnowledgeSource } from "@agentcontext/domain";
import type { SourceSyncCommit } from "@agentcontext/ports";
import type { z } from "zod";
import { IamState } from "./iam-state";
import { requireState, same, type KnowledgeRequest, type KnowledgeRows } from "./knowledge-state";
import { fingerprint, type Row, type Scope } from "./schema";
import type { TransactionContext } from "./transaction";
import { PersistenceError } from "./errors";

async function sourceScope(tx: TransactionContext, actor: Scope, connectorId: string, repositoryId: number) {
  const state = new IamState(tx,actor.organisationId), { workspaceId } = actor;
  const connector = await state.one("connector_activations",{ workspaceId,id: connectorId,status: "active" });
  requireState(connector?.githubEnrollment && connector.resources.some(({ member,capabilities }) =>
    member.provider === "github" && member.kind === "repository" && member.region === null &&
    member.providerResourceId === String(repositoryId) && capabilities.includes("read")));
  requireState(await state.one("workspace_modes",{ workspaceId,status: "active",mode: connector.mode }));
  const share = connector.mode === "managed" && await state.one("connector_shares",{ workspaceId,connectorId,status: "active" });
  requireState(connector.mode === "independent" || (share && share.githubRepositoryIds?.includes(repositoryId)));
  const credential = await state.one("connector_credentials",{ "binding.provider": "github","binding.connectorId": connectorId,
    "binding.workspaceId": connector.mode === "managed" ? null : workspaceId,"binding.originId": connector.originId,
    activeVersion: { $ne: null },revokedAt: null });
  requireState(credential?.activeVersion);
  const version = await state.one("connector_credential_versions",{ credentialId: credential.credentialId,"ref.versionId": credential.activeVersion });
  requireState(version);
  const operation = await state.one("connector_credential_operations",{ credentialId: credential.credentialId,
    operationId: version.operationId,state: "activated" });
  requireState(operation?.verifiedProjection?.github && operation.githubRetiredAt === undefined);
  return { digest: fingerprint([connector,share,credential,version,operation.verifiedProjection]), revision: credential.revision,
    credentialId: credential.credentialId,versionId: credential.activeVersion,authentication: credential.binding.authentication };
}

type Seal = NonNullable<Row<"knowledge_snapshots">["githubAcquisition"]>;
const signedSeal = (scope: Scope,sourceId: string,seal: Omit<Seal,"signature">) =>
  Buffer.from(fingerprint(["github-source-acquisition-v1",scope,sourceId,seal]),"hex");

function verifies(scope: Scope,sourceId: string,record: Seal,publicKey: string) {
  const { signature,...seal } = record;
  const verifier = createPublicKey({ key: Buffer.from(publicKey,"base64url"),format: "der",type: "spki" });
  return verifier.asymmetricKeyType === "ed25519" &&
    verify(null,signedSeal(scope,sourceId,seal),verifier,Buffer.from(signature,"base64url"));
}

export async function retainedGitHubSourceIsAuthentic(rows: KnowledgeRows,snapshot: Row<"knowledge_snapshots">,
  origin: KnowledgeSource | undefined,saved: KnowledgeSource | undefined,verificationKey: (connectorId: string) => string | undefined) {
  const { value,githubAcquisition: seal } = snapshot;
  if (!origin || !saved || origin.type !== saved.type || origin.id !== value.sourceId || saved.id !== value.sourceId ||
      value.workspaceId !== rows.scope.workspaceId || origin.workspaceId !== value.workspaceId || saved.workspaceId !== value.workspaceId) return false;
  if (!seal) {
    if (value.metadata.trust === "untrusted-external") return false;
    if (origin.type !== "git" || saved.type !== "git") return true;
    const connectors = [origin.connectorId,saved.connectorId];
    return !connectors.some(id => verificationKey(id)) &&
      !(await rows.one("connector_activations",{ id: { $in: connectors },githubEnrollment: { $exists: true } }));
  }
  const key = verificationKey(seal.connectorId);
  if (!key || saved.type !== "git" || snapshot.bindingVersion !== seal.sourceRevision || saved.connectorId !== seal.connectorId ||
    saved.configuration.repository !== String(seal.repositoryId) || fingerprint(saved.configuration) !== seal.configurationDigest ||
    await githubSourceSnapshotId(saved.id,seal.id,value.externalResourceId) !== value.id ||
    !seal.itemDigests.includes(fingerprint(sourceSnapshotItem(value))) || value.externalRevision !== seal.commitSha ||
    value.metadata.ownerId !== String(seal.ownerId) || Date.parse(value.capturedAt) > seal.acquiredAt ||
    !verifies(rows.scope,saved.id,seal,key)) return false;
  const custody = await sourceScope(rows.tx,rows.scope,seal.connectorId,seal.repositoryId).catch((error: unknown) => {
    if (error instanceof PersistenceError && error.code === "conflict") return null;
    throw error;
  });
  if (!custody || custody.digest !== seal.scopeDigest) return false;
  const acquisition = seal.origin;
  return !acquisition || (acquisition.credentialId === custody.credentialId && acquisition.versionId === custody.versionId &&
    acquisition.credentialRevision === custody.revision && acquisition.connection.authentication === custody.authentication &&
    acquisition.requestedRef === saved.configuration.branch && value.metadata.requestedRef === acquisition.requestedRef);
}

// Called by the protected workload after the last custody and scope observation.
export async function sealGitHubSource(rows: KnowledgeRows, request: KnowledgeRequest, binding: {
  sourceId: string; sourceRevision: number; configurationDigest: string; connectorId: string; repositoryId: number;
  ownerId: number; commitSha: string; versionId: string; connection: GitHubConnection; requestedRef: string;
}, batch: z.output<typeof githubSourceBatch>, sign: (value: Uint8Array) => string) {
  const scope = await sourceScope(rows.tx,request.actor,binding.connectorId,binding.repositoryId);
  const acquiredAt = request.clock.now().getTime();
  requireState(scope.revision === batch.credentialRevision && scope.versionId === binding.versionId &&
    scope.authentication === binding.connection.authentication && acquiredAt < batch.validUntil);
  const seal = {
    id: batch.acquisitionId,principalId: request.actor.principalId,sessionId: request.actor.sessionId,
    sourceRevision: binding.sourceRevision,configurationDigest: binding.configurationDigest,
    connectorId: binding.connectorId,repositoryId: binding.repositoryId,ownerId: binding.ownerId,commitSha: binding.commitSha,
    iamRevision: request.iamRevision,authorityRevision: request.authorityRevision,dependencyRevision: request.dependencyRevision,
    acquiredAt,validUntil: batch.validUntil,scopeDigest: scope.digest,batchDigest: fingerprint([batch.items,batch.failures]),
    origin: { connection: binding.connection,credentialId: scope.credentialId,versionId: scope.versionId,
      credentialRevision: scope.revision,requestedRef: binding.requestedRef },
    itemDigests: batch.items.map(item => fingerprint(item))
  };
  const signature = sign(signedSeal(rows.scope,binding.sourceId,seal));
  const changed = await rows.tx.collection("source_bindings").updateOne({ ...rows.scope,id: binding.sourceId,revision: binding.sourceRevision },
    { $set: { githubAcquisition: { ...seal,signature } } });
  requireState(changed.matchedCount);
}

export async function validateGitHubSourcePublication(rows: KnowledgeRows, request: KnowledgeRequest, commit: SourceSyncCommit,
  history: readonly Row<"knowledge_snapshots">[], verificationKey: (connectorId: string) => string | undefined) {
  const { previous,repositoryAcquisition: batch } = commit;
  if (previous.type !== "git") { requireState(!batch); return; }
  const activation = await rows.one("connector_activations",{ id: previous.connectorId });
  const row = await rows.one("source_bindings",{ id: previous.id });
  const draft = row?.githubAcquisition;
  if (!activation?.githubEnrollment && !batch && !draft &&
      !history.some(snapshot => snapshot.githubAcquisition || snapshot.value.metadata.trust === "untrusted-external")) return;
  const key = verificationKey(previous.connectorId);
  requireState(row && draft?.itemDigests && batch && key && same(row.value,previous) && draft.id === batch.acquisitionId);
  const seal: Seal = { ...draft,itemDigests: draft.itemDigests };
  requireState(
    seal.principalId === request.actor.principalId && seal.sessionId === request.actor.sessionId &&
    seal.sourceRevision === row.revision && seal.configurationDigest === fingerprint(previous.configuration) &&
    seal.iamRevision === request.iamRevision && seal.authorityRevision === request.authorityRevision &&
    seal.dependencyRevision === request.dependencyRevision && seal.connectorId === previous.connectorId &&
    String(seal.repositoryId) === previous.configuration.repository &&
    seal.acquiredAt <= request.clock.now().getTime() && request.clock.now().getTime() < seal.validUntil &&
    batch.items.length <= githubSnapshotLimits.files && batch.failures.length <= 1 &&
    seal.batchDigest === fingerprint([batch.items,batch.failures]) && !commit.documents.length && !commit.notes.length &&
    new Set(batch.items.map(item => item.externalResourceId)).size === batch.items.length);
  requireState(verifies(rows.scope,previous.id,seal,key) && same(seal.itemDigests,batch.items.map(item => fingerprint(item))));
  request.narrow(seal.validUntil);
  const scope = await sourceScope(rows.tx,request.actor,seal.connectorId,seal.repositoryId);
  requireState(scope.digest === seal.scopeDigest);
  const additions = [...commit.snapshots];
  const snapshotIds: string[] = [];
  const retainedSnapshots = history.map(snapshot => snapshot.value);
  for (const item of batch.items) {
    requireState(item.externalRevision === seal.commitSha && item.metadata.ownerId === String(seal.ownerId) &&
      item.metadata.providerResourceId === String(seal.repositoryId) && item.metadata.credentialVersion === String(scope.revision));
    const reused = reusableSourceSnapshot(retainedSnapshots,item);
    if (reused) {
      snapshotIds.push(reused.id);
      continue;
    }
    const snapshot = additions.shift();
    const id = await githubSourceSnapshotId(previous.id,seal.id,item.externalResourceId);
    requireState(snapshot?.id === id && same(sourceSnapshotItem(snapshot),item) && snapshot.sourceId === previous.id &&
      snapshot.workspaceId === previous.workspaceId && snapshot.capturedAt === commit.updated.lastSyncedAt &&
      Date.parse(snapshot.capturedAt) <= seal.acquiredAt);
    snapshotIds.push(id);
  }
  const time = commit.updated.lastSyncedAt;
  requireState(time && !additions.length);
  const planned = sourceSyncOutcome(previous,snapshotIds,commit.snapshots.length,batch.failures,time);
  const { id: _jobId,...job } = commit.job ?? { id: undefined };
  requireState(same(planned.updated,commit.updated) && same(planned.job,commit.job ? job : null) &&
    commit.audit.action === "knowledge-source:sync" && commit.audit.resourceId === previous.id &&
    commit.audit.outcome === (batch.failures.length ? "failure" : "success"));
  return seal;
}
