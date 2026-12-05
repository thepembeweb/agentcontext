import { createPublicKey, verify } from "node:crypto";
import { githubSnapshotLimits, type githubSourceBatch } from "@agentcontext/contracts/github-reads";
import { reusableSourceSnapshot, sourceSnapshotItem, sourceSyncOutcome, type SourceSnapshot } from "@agentcontext/domain";
import type { SourceSyncCommit } from "@agentcontext/ports";
import type { z } from "zod";
import { IamState } from "./iam-state";
import { requireState, same, type KnowledgeRequest, type KnowledgeRows } from "./knowledge-state";
import { fingerprint, type Attribution, type Row, type Scope } from "./schema";
import type { TransactionContext } from "./transaction";

async function sourceScope(tx: TransactionContext, actor: Attribution, connectorId: string, repositoryId: number) {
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
  return { digest: fingerprint([connector,share,credential,version,operation.verifiedProjection]), revision: credential.revision, versionId: credential.activeVersion };
}

type Seal = NonNullable<Row<"source_bindings">["githubAcquisition"]>;
const signedSeal = (scope: Scope,sourceId: string,seal: Omit<Seal,"signature">) =>
  Buffer.from(fingerprint(["github-source-acquisition-v1",scope,sourceId,seal]),"hex");

// Called by the protected workload after the last custody and scope observation.
export async function sealGitHubSource(rows: KnowledgeRows, request: KnowledgeRequest, binding: {
  sourceId: string; sourceRevision: number; configurationDigest: string; connectorId: string; repositoryId: number;
  ownerId: number; commitSha: string; versionId: string;
}, batch: z.output<typeof githubSourceBatch>, sign: (value: Uint8Array) => string) {
  const scope = await sourceScope(rows.tx,request.actor,binding.connectorId,binding.repositoryId);
  const acquiredAt = request.clock.now().getTime();
  requireState(scope.revision === batch.credentialRevision && scope.versionId === binding.versionId && acquiredAt < batch.validUntil);
  const seal = {
    id: batch.acquisitionId,principalId: request.actor.principalId,sessionId: request.actor.sessionId,
    sourceRevision: binding.sourceRevision,configurationDigest: binding.configurationDigest,
    connectorId: binding.connectorId,repositoryId: binding.repositoryId,ownerId: binding.ownerId,commitSha: binding.commitSha,
    iamRevision: request.iamRevision,authorityRevision: request.authorityRevision,dependencyRevision: request.dependencyRevision,
    acquiredAt,validUntil: batch.validUntil,scopeDigest: scope.digest,batchDigest: fingerprint([batch.items,batch.failures])
  };
  const signature = sign(signedSeal(rows.scope,binding.sourceId,seal));
  const changed = await rows.tx.collection("source_bindings").updateOne({ ...rows.scope,id: binding.sourceId,revision: binding.sourceRevision },
    { $set: { githubAcquisition: { ...seal,signature } } });
  requireState(changed.matchedCount);
}

export async function validateGitHubSourcePublication(rows: KnowledgeRows, request: KnowledgeRequest, commit: SourceSyncCommit,
  history: readonly SourceSnapshot[], verificationKey?: string) {
  const { previous,repositoryAcquisition: batch } = commit;
  if (previous.type !== "git") { requireState(!batch); return; }
  const activation = await rows.one("connector_activations",{ id: previous.connectorId });
  const row = await rows.one("source_bindings",{ id: previous.id });
  const seal = row?.githubAcquisition;
  if (!activation?.githubEnrollment && !batch && !seal &&
      !history.some(snapshot => snapshot.metadata.resourceId === previous.connectorId && snapshot.metadata.trust === "untrusted-external")) return;
  requireState(row && seal && batch && verificationKey && same(row.value,previous) && seal.id === batch.acquisitionId &&
    seal.principalId === request.actor.principalId && seal.sessionId === request.actor.sessionId &&
    seal.sourceRevision === row.revision && seal.configurationDigest === fingerprint(previous.configuration) &&
    seal.iamRevision === request.iamRevision && seal.authorityRevision === request.authorityRevision &&
    seal.dependencyRevision === request.dependencyRevision && seal.connectorId === previous.connectorId &&
    String(seal.repositoryId) === previous.configuration.repository &&
    seal.acquiredAt <= request.clock.now().getTime() && request.clock.now().getTime() < seal.validUntil &&
    batch.items.length <= githubSnapshotLimits.files && batch.failures.length <= 1 &&
    seal.batchDigest === fingerprint([batch.items,batch.failures]) && !commit.documents.length && !commit.notes.length &&
    new Set(batch.items.map(item => item.externalResourceId)).size === batch.items.length);
  const { signature,...signed } = seal;
  const verifier = createPublicKey({ key: Buffer.from(verificationKey,"base64url"),format: "der",type: "spki" });
  requireState(verifier.asymmetricKeyType === "ed25519" &&
    verify(null,signedSeal(rows.scope,previous.id,signed),verifier,Buffer.from(signature,"base64url")));
  request.narrow(seal.validUntil);
  const scope = await sourceScope(rows.tx,request.actor,seal.connectorId,seal.repositoryId);
  requireState(scope.digest === seal.scopeDigest);
  const additions = [...commit.snapshots];
  const snapshotIds = batch.items.map(item => {
    requireState(item.externalRevision === seal.commitSha && item.metadata.ownerId === String(seal.ownerId) &&
      item.metadata.providerResourceId === String(seal.repositoryId) && item.metadata.credentialVersion === String(scope.revision));
    const reused = reusableSourceSnapshot(history,item);
    if (reused) return reused.id;
    const snapshot = additions.shift();
    requireState(snapshot && same(sourceSnapshotItem(snapshot),item) && snapshot.sourceId === previous.id &&
      snapshot.workspaceId === previous.workspaceId && snapshot.capturedAt === commit.updated.lastSyncedAt);
    return snapshot.id;
  });
  const time = commit.updated.lastSyncedAt;
  requireState(time && !additions.length);
  const planned = sourceSyncOutcome(previous,snapshotIds,commit.snapshots.length,batch.failures,time);
  const { id: _jobId,...job } = commit.job ?? { id: undefined };
  requireState(same(planned.updated,commit.updated) && same(planned.job,commit.job ? job : null) &&
    commit.audit.action === "knowledge-source:sync" && commit.audit.resourceId === previous.id &&
    commit.audit.outcome === (batch.failures.length ? "failure" : "success"));
}
