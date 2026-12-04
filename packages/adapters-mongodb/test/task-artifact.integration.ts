import { expect, it } from "vitest";
import { sha256, type Artifact, type StoredArtifactVersion } from "@agentcontext/domain";
import type { ArtifactContentRead, ContentIdentity } from "@agentcontext/ports";
import { MongoArtifacts } from "../src/task-artifacts";
import { MongoArtifactUploads } from "../src/task-uploads";
import { prepareTaskIntegrationSchema, validateRecords } from "../src/migrations";
import { MongoInfrastructure } from "../src/connection";
import { testDatabase, testSettings } from "./database";
import { timestamp } from "./fixtures";
import { event, owner } from "./task-fixture";

class FixtureBytes {
  readonly objects = new Map<string,{ text: string; version: string }>();
  private sequence = 0;
  failDeletion = false;
  async prepare(ref: ContentIdentity, text: string) {
    if (ref.digest !== await sha256(text) || ref.size !== Buffer.byteLength(text)) return () => "integrity" as const;
    if (!this.objects.has(ref.digest)) this.objects.set(ref.digest,{ text, version: "object-version-" + ++this.sequence });
    return (commit: () => boolean) => commit() ? "committed" as const : "unavailable" as const;
  }
  async read(ref: ContentIdentity): Promise<ArtifactContentRead> {
    const blob = this.objects.get(ref.digest);
    return blob ? { status: "available",text: blob.text,current: () => true } : { status: "unavailable" };
  }
  async currentObjectVersion(ref: ContentIdentity) { return this.objects.get(ref.digest)?.version ?? null; }
  async removeObjectVersion(ref: ContentIdentity, version: string) {
    if (this.failDeletion) throw Error("interrupted cleanup");
    if (this.objects.get(ref.digest)?.version === version) this.objects.delete(ref.digest);
  }
}

it("publishes only verified bytes with the authorized immutable version and recovers interrupted cleanup", async () => {
  const f = await testDatabase(), reopened = await MongoInfrastructure.open(testSettings(f.database));
  try {
    await prepareTaskIntegrationSchema(f.runtime);
    let now = Date.parse(timestamp), allowed = true;
    const clock = { now: () => new Date(now) }, provider = new FixtureBytes();
    const uploads = new MongoArtifactUploads(f.runtime,owner,provider,clock,60000);
    const storageAfterRestart = new MongoArtifactUploads(reopened,owner,provider,clock,60000);
    const open = () => MongoArtifacts.open(reopened,owner,async () => { if (!allowed) throw Error("denied"); });
    const repo = await open(), id = "artifact-" + "a".repeat(64);
    const text = '{"report":1}', source = { kind: "lambda-investigation" as const,executionId: "execution-1" };
    const v: StoredArtifactVersion = { artifactId: id,version: 1,parentVersion: null,createdBy: owner.ownerId,createdAt: timestamp,
      schema: source.kind,schemaVersion: 1,digest: await sha256(text),size: Buffer.byteLength(text),mode: "simulated-graph",
      completeness: "complete", storageRef: id + "/1",fingerprint: "1".repeat(64),source,provenance: { principalId: owner.ownerId,
        agentProfileId: "agent",agentProfileVersionId: "version",graph: { id: "graph-investigator",version: 2 },
        compositionDigest: "2".repeat(64),source,evidence: [],authorities: [],citations: [] } };
    const artifact: Artifact = { ...owner,id,kind: source.kind,title: "Investigation",latestVersion: 1,revision: 1,status: "active",
      createdAt: timestamp,updatedAt: timestamp };
    const input = { artifact,version: v,expected: 0,key: { id: "3".repeat(64),fingerprint: v.fingerprint },
      events: [{ ...event("capture",id),action: "artifact:create" as const,resourceType: "artifact" }],current: () => true };
    const publish = await uploads.prepare(v,text);
    expect((await open()).get(id)).toBeNull();
    allowed = false;
    await expect(repo.commit({ ...input,publish })).rejects.toThrow();
    expect((await open()).get(id)).toBeNull();
    expect(await f.db.collection("task_artifact_receipts").countDocuments()).toBe(0);
    allowed = true;
    expect(await (await open()).commit({ ...input,publish: await storageAfterRestart.prepare(v,text) })).toBe("committed");
    expect((await open()).get(id)?.versions).toHaveLength(1);
    expect(await (await open()).commit({ ...input,publish })).toBe("stale");
    const other = await MongoArtifacts.open(reopened,{ ...owner,workspaceId: "other" },async () => {});
    expect(other.get(id)).toBeNull();
    const orphanText = '{"report":2}', orphan = { ...v,version: 2,storageRef: id + "/2",digest: await sha256(orphanText) };
    await uploads.prepare(orphan,orphanText);
    now += 60001;
    expect(await uploads.cleanup(8)).toEqual({ candidates: 1,removed: 0,deferred: 0 });
    provider.failDeletion = true;
    await expect(uploads.cleanup(8,false)).rejects.toThrow("interrupted cleanup");
    expect((await open()).get(id)?.versions).toHaveLength(1);
    now += 60001; provider.failDeletion = false;
    expect(await storageAfterRestart.cleanup(8,false)).toMatchObject({ candidates: 1,removed: 1 });
    expect(await provider.currentObjectVersion(orphan)).toBeNull();
    expect(await storageAfterRestart.read(v)).toMatchObject({ status: "available",text });
    await validateRecords(f.db);
  } finally { await reopened.close(); await f.close(); }
}, 90000);
