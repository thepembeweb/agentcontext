import { artifactIdPattern, artifactLimits, type ArtifactScope } from "@agentcontext/domain";
import type { ArtifactStorage, Clock, ContentIdentity, PublishArtifactContent } from "@agentcontext/ports";
import type { TransactionContext } from "./transaction";
import type { MongoInfrastructure } from "./connection";
import { decode, fingerprint } from "./schema";
import { fail } from "./errors";
import { captureTaskOwner, fenceTaskCapacity } from "./task-triggers";
import { appendAudit } from "./records";

interface VersionedStorage extends ArtifactStorage {
  currentObjectVersion(ref: ContentIdentity): Promise<string | null>;
  removeObjectVersion(ref: ContentIdentity, version: string): Promise<void>;
}
export function uploadIdentity(ref: ContentIdentity): ContentIdentity {
  const { artifactId,version,storageRef,digest,size } = ref;
  if (!artifactIdPattern.test(artifactId) || !Number.isSafeInteger(version) || version < 1 || version > artifactLimits.versions ||
      storageRef !== artifactId + "/" + version || !/^[a-f0-9]{64}$/u.test(digest) || !Number.isSafeInteger(size) ||
      size < 1 || size > artifactLimits.contentBytes) fail("invalid_input");
  return { artifactId,version,storageRef,digest,size };
}

/** Persist the upload identity before PUT. Only a ready journal entry can become a readable version. */
export class MongoArtifactUploads implements ArtifactStorage {
  private readonly scope: ArtifactScope;
  constructor(private readonly runtime: MongoInfrastructure, scope: ArtifactScope, private readonly store: VersionedStorage,
    private readonly clock: Clock, private readonly graceMs: number) {
    this.scope = captureTaskOwner(scope);
    if (!Number.isSafeInteger(graceMs) || graceMs < 60000 || graceMs > 365 * 86400000) fail("invalid_input");
  }
  private nextCheck() { return new Date(this.clock.now().getTime() + this.graceMs).toISOString(); }
  read(identity: ContentIdentity) { return this.store.read(uploadIdentity(identity)); }

  async prepare(identity: ContentIdentity, text: string): Promise<PublishArtifactContent> {
    const ref = uploadIdentity(identity), key = { ...this.scope,id: fingerprint(ref) };
    const epoch = await this.runtime.transaction("artifact-stage",async tx => {
      const collection = tx.collection("task_uploads");
      const found = await collection.findOne(key);
      const prior = found && decode("task_uploads",found);
      if (prior?.phase === "collecting") fail("conflict");
      if (prior?.phase === "referenced") return null;
      const epoch = prior && prior.phase !== "cleaned" ? prior.epoch : (prior?.epoch ?? 0) + 1;
      const phase = prior?.phase === "ready" ? "ready" : "uploading";
      const next = decode("task_uploads",{ ...key,schemaVersion: 1,ref,phase,epoch,checkAt: this.nextCheck() });
      if (!prior || prior.phase === "cleaned") {
        await fenceTaskCapacity(tx,this.scope.organisationId);
        const staged = { ...this.scope,phase: { $in: ["uploading","ready","collecting"] } };
        if (await collection.count(staged,artifactLimits.keys) >= artifactLimits.keys ||
            await collection.sum({ ...this.scope,phase: { $ne: "cleaned" } },"ref.size") + ref.size > artifactLimits.totalBytes)
          return "full" as const;
      }
      if (!prior) await collection.insertOne(next);
      else if (!(await collection.replaceOne({ ...key,epoch: prior.epoch },next)).matchedCount) fail("conflict");
      return epoch;
    });
    // The provider operation is outside MongoDB retries. The S3 callback has no database effects.
    if (epoch === "full") return () => "full";
    if (epoch === null) {
      const stored = await this.store.read(ref);
      if (stored.status !== "available") return () => stored.status;
      return publish => stored.text === text && stored.current() && publish() ? "committed" : "unavailable";
    }
    const prepare = await this.store.prepare(ref,text);
    const result = prepare(() => true);
    if (result !== "committed") return () => result;
    const ready = await this.runtime.transaction("artifact-verified",async tx => {
      const collection = tx.collection("task_uploads");
      if (await collection.findOne({ ...key,phase: "referenced" })) return true;
      return !!(await collection.updateOne({ ...key,phase: { $in: ["uploading","ready"] },epoch },{ $set: { phase: "ready",checkAt: this.nextCheck() } })).matchedCount;
    });
    return publish => ready && publish() ? "committed" : "unavailable";
  }

  async cleanup(limit: number, dryRun = true, authorize?: (tx: TransactionContext) => Promise<() => boolean>) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64) fail("invalid_input");
    const now = this.clock.now().toISOString();
    const permit = async (tx: TransactionContext) => {
      const current = await authorize?.(tx) ?? (() => true);
      if (!current()) fail("not_found");
      return current;
    };
    const docs = await this.runtime.transaction("artifact-cleanup-preview",async tx => {
      const current = await permit(tx);
      const rows = await tx.collection("task_uploads").page({
        ...this.scope,checkAt: { $type: "string",$lte: now } },{ checkAt: 1,id: 1 },limit,"upload_cleanup_due");
      if (!current()) fail("not_found");
      return rows;
    });
    const summary = { candidates: docs.length, removed: 0, deferred: 0 };
    if (dryRun) return summary;
    for (const doc of docs) {
      const row = decode("task_uploads",doc), ref = uploadIdentity(row.ref);
      if (row.phase === "referenced" || row.id !== fingerprint(ref)) fail("invalid_record");
      const key = { ...this.scope,id: row.id };
      const claim = await this.runtime.transaction("artifact-cleanup-claim",async tx => {
        const current = await permit(tx);
        // Publication serializes on this same row, including when metadata did not exist at scan time.
        const result = await tx.collection("task_uploads").updateOne({ ...key,phase: row.phase,epoch: row.epoch,checkAt: row.checkAt },
          { $set: { phase: "collecting",checkAt: this.nextCheck() },$inc: { epoch: 1 } });
        if (!result.modifiedCount) return false;
        const referenced = await tx.collection("task_artifacts").findOne({ ...this.scope,id: ref.artifactId,
          versions: { $elemMatch: { version: ref.version,digest: ref.digest } } });
        if (referenced) fail("invalid_record");
        if (!current()) fail("not_found");
        return true;
      });
      if (!claim) { summary.deferred++; continue; }
      const held = { ...key,phase: "collecting",epoch: row.epoch+1 };
      // Check ownership AFTER selecting an exact S3 version. A delayed delete can never target a later upload.
      const version = await this.store.currentObjectVersion(ref);
      const current = await this.runtime.transaction("artifact-cleanup-fence",async tx => {
        const permission = await permit(tx);
        return await tx.collection("task_uploads").findOne(held) ? permission : () => false;
      });
      if (!current()) {
        summary.deferred++; continue;
      }
      if (version) await this.store.removeObjectVersion(ref,version);
      const settled = await this.runtime.transaction("artifact-cleanup-settle",async tx => {
        const result = await tx.collection("task_uploads").updateOne(held,{ $set: { phase: "cleaned",checkAt: this.nextCheck() } });
        if (result.modifiedCount && version) {
          const receipt = fingerprint(["artifact-cleanup",key,held.epoch]);
          await appendAudit(tx,{ id: receipt,organisationId: key.organisationId,workspaceId: key.workspaceId,actorId: null,
            action: "artifact:cleanup",resourceType: "artifact",resourceId: ref.artifactId,outcome: "success",requestId: receipt,
            timestamp: this.clock.now().toISOString(),metadata: { revisionId: String(ref.version) } });
        }
        return result;
      });
      if (settled.modifiedCount && version) summary.removed++;
    }
    return summary;
  }
}
