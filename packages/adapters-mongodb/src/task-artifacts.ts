import { artifactLimits, type Artifact, type ArtifactScope } from "@agentcontext/domain";
import type { ArtifactOutcome, ArtifactRepository, ArtifactRow } from "@agentcontext/ports";
import { appendAudit } from "./records";
import { decode, fingerprint } from "./schema";
import { captureTaskOwner, fenceTaskCapacity, sameOwner } from "./task-triggers";
import type { TransactionContext } from "./transaction";
import type { MongoInfrastructure } from "./connection";
import { fail } from "./errors";
import { uploadIdentity } from "./task-uploads";

/** Freshly re-establish access to the exact source and version inside the metadata transaction. */
type ArtifactFence = (tx: TransactionContext, artifact: Artifact, version: ArtifactRow["versions"][number] | undefined) => Promise<void>;
export class MongoArtifacts implements ArtifactRepository {
  private constructor(private readonly runtime: MongoInfrastructure, private readonly scope: ArtifactScope,
    private readonly rows: Map<string, ArtifactRow>, private readonly fence: ArtifactFence) {}

  static async open(runtime: MongoInfrastructure, trusted: ArtifactScope, fence: ArtifactFence) {
    const scope = captureTaskOwner(trusted);
    const rows = await runtime.transaction("artifact-metadata",async tx => {
      const docs = await tx.collection("task_artifacts").page(scope,{ id: 1 },artifactLimits.artifacts + 1);
      if (docs.length > artifactLimits.artifacts) fail("invalid_record");
      return docs.map(doc => {
        const row = decode("task_artifacts",doc);
        return [row.id,{ artifact: row.value, versions: row.versions }] as const;
      });
    });
    return new MongoArtifacts(runtime,scope,new Map(rows),fence);
  }
  get(id: string) { return structuredClone(this.rows.get(id) ?? null); }
  revision(id: string) { return this.rows.get(id)?.artifact.revision; }
  list(scope: ArtifactScope) {
    return sameOwner(this.scope,scope) ? [...this.rows.values()].map(r => structuredClone(r.artifact)) : [];
  }
  async commit(input: Parameters<ArtifactRepository["commit"]>[0]): Promise<ArtifactOutcome> {
    const { artifact, version, key, events, expected } = structuredClone({ artifact: input.artifact, version: input.version,
      key: input.key, events: input.events, expected: input.expected });
    if (!input.current() || !sameOwner(this.scope,artifact) || !events.length || events.some(e =>
      e.organisationId !== artifact.organisationId || e.workspaceId !== artifact.workspaceId ||
      e.actorId !== artifact.ownerId || e.resourceId !== artifact.id)) return "unavailable";
    if (version) {
      const staged = input.publish?.(input.current);
      if (staged !== "committed") return staged ?? "unavailable";
    }
    const result = await this.runtime.transaction("artifact-publish",async tx => {
      const filter = { ...this.scope,id: artifact.id };
      const found = await tx.collection("task_artifacts").findOne(filter);
      const previous = found && decode("task_artifacts",found);
      const prior = previous?.value;
      await this.fence(tx,artifact,version ?? previous?.versions.find(v => v.fingerprint === key?.fingerprint) ?? previous?.versions.at(-1));
      if (!input.current()) fail("not_found");
      if ((prior?.revision ?? 0) !== expected)
        return { outcome: "stale" as const, row: previous && { artifact: previous.value, versions: previous.versions } };
      await fenceTaskCapacity(tx,this.scope.organisationId);
      if (prior && (prior.status === "archived" || prior.kind !== artifact.kind || prior.title !== artifact.title ||
          prior.createdAt !== artifact.createdAt)) return { outcome: "conflict" as const };
      const versions = previous?.versions ?? [];
      if (version && (version.version !== versions.length+1 || artifact.revision !== expected+1 || artifact.status !== "active" ||
          versions.some(v => v.fingerprint === version.fingerprint)) ||
          !version && (!prior || (artifact.status === "archived" ? artifact.revision !== expected+1 ||
          artifact.latestVersion !== prior.latestVersion : fingerprint(artifact) !== fingerprint(prior)))) return { outcome: "conflict" as const };
      if (!prior && await tx.collection("task_artifacts").count(this.scope,artifactLimits.artifacts) >= artifactLimits.artifacts ||
          version && version.version > artifactLimits.versions) return { outcome: "full" as const };
      const row = decode("task_artifacts",{ ...filter,schemaVersion: 1,value: artifact,versions: version ? [...versions,version] : versions });
      if (key) {
        const receiptKey = { ...this.scope,id: key.id };
        const stored = await tx.collection("task_artifact_receipts").findOne(receiptKey);
        const match = row.versions.find(v => v.fingerprint === key.fingerprint);
        if (!match) return { outcome: "conflict" as const };
        if (stored) {
          const known = decode("task_artifact_receipts",stored);
          if (known.artifactId !== artifact.id || known.fingerprint !== key.fingerprint || known.version !== match.version)
            return { outcome: "conflict" as const };
        } else {
          if (await tx.collection("task_artifact_receipts").count(this.scope,artifactLimits.keys) >= artifactLimits.keys)
            return { outcome: "full" as const };
          await tx.collection("task_artifact_receipts").insertOne(decode("task_artifact_receipts",{
            ...receiptKey,schemaVersion: 1,artifactId: artifact.id,version: match.version,fingerprint: key.fingerprint }));
        }
      }
      if (version) {
        const stage = { ...this.scope,id: fingerprint(uploadIdentity(version)),phase: "ready" };
        if (!(await tx.collection("task_uploads").updateOne(stage,{ $set: { phase: "referenced",checkAt: null } })).modifiedCount)
          fail("conflict");
      }
      if (!prior) await tx.collection("task_artifacts").insertOne(row);
      else if (!(await tx.collection("task_artifacts").replaceOne({ ...filter,"value.revision": expected },row)).matchedCount) fail("conflict");
      for (const event of events) await appendAudit(tx,event);
      if (!input.current()) fail("not_found");
      return { outcome: "committed" as const, row: { artifact: row.value, versions: row.versions } };
    });
    if (result.row) this.rows.set(artifact.id,result.row);
    return result.outcome;
  }
}
