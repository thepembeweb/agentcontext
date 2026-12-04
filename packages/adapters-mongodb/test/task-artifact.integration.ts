import { expect, it } from "vitest";
import { artifactLimits, sha256, type Artifact, type StoredArtifactVersion } from "@agentcontext/domain";
import type { ArtifactContentRead, ContentIdentity } from "@agentcontext/ports";
import { MongoArtifacts } from "../src/task-artifacts";
import { MongoArtifactUploads } from "../src/task-uploads";
import { prepareTaskIntegrationSchema, validateRecords } from "../src/migrations";
import { MongoInfrastructure } from "../src/connection";
import { testDatabase, testSettings } from "./database";
import { timestamp } from "./fixtures";
import { event, organisationFixture, owner } from "./task-fixture";
import { decode, fingerprint } from "../src/schema";

class FixtureBytes {
  readonly objects = new Map<string,{ text: string; version: string }>();
  private sequence = 0;
  failDeletion = false;
  beforeInspect?: () => Promise<void>;
  async prepare(ref: ContentIdentity, text: string) {
    if (ref.digest !== await sha256(text) || ref.size !== Buffer.byteLength(text)) return () => "integrity" as const;
    if (!this.objects.has(ref.digest)) this.objects.set(ref.digest,{ text, version: "object-version-" + ++this.sequence });
    return (commit: () => boolean) => commit() ? "committed" as const : "unavailable" as const;
  }
  async read(ref: ContentIdentity): Promise<ArtifactContentRead> {
    const blob = this.objects.get(ref.digest);
    return blob ? { status: "available",text: blob.text,current: () => true } : { status: "unavailable" };
  }
  async currentObjectVersion(ref: ContentIdentity) {
    const before = this.beforeInspect;
    delete this.beforeInspect;
    await before?.();
    return this.objects.get(ref.digest)?.version ?? null;
  }
  async removeObjectVersion(ref: ContentIdentity, version: string) {
    if (this.failDeletion) throw Error("interrupted cleanup");
    if (this.objects.get(ref.digest)?.version === version) this.objects.delete(ref.digest);
  }
}

it("publishes only verified bytes with the authorized immutable version and recovers interrupted cleanup", async () => {
  const f = await testDatabase(), reopened = await MongoInfrastructure.open(testSettings(f.database));
  try {
    await prepareTaskIntegrationSchema(f.runtime);
    await f.db.collection("iam_organisations").insertOne(organisationFixture());
    let now = Date.parse(timestamp), allowed = true;
    const clock = { now: () => new Date(now) }, provider = new FixtureBytes();
    const uploads = new MongoArtifactUploads(f.runtime,owner,provider,clock,60000);
    const storageAfterRestart = new MongoArtifactUploads(reopened,owner,provider,clock,60000);
    const open = () => MongoArtifacts.open(reopened,owner,async () => { if (!allowed) throw Error("denied"); });
    const repo = await open();
    const text = '{"report":1}', source = { kind: "lambda-investigation" as const,executionId: "execution-1" };
    const id = "artifact-" + fingerprint([owner,source]);
    const v: StoredArtifactVersion = { artifactId: id,version: 1,parentVersion: null,createdBy: owner.ownerId,createdAt: timestamp,
      schema: source.kind,schemaVersion: 1,digest: await sha256(text),size: Buffer.byteLength(text),mode: "simulated-graph",
      completeness: "complete", storageRef: id + "/1",fingerprint: "1".repeat(64),source,provenance: { principalId: owner.ownerId,
        agentProfileId: "agent",agentProfileVersionId: "version",graph: { id: "graph-investigator",version: 2 },
        compositionDigest: "2".repeat(64),source,evidence: [],authorities: [],citations: [] } };
    v.fingerprint = fingerprint([id,v.digest,v.provenance]);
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
    const targetText = '{"report":3}', target: StoredArtifactVersion = { ...v,version: 2,parentVersion: 1,
      storageRef: id + "/2",digest: await sha256(targetText) };
    target.fingerprint = fingerprint([id,target.digest,target.provenance]);
    await uploads.prepare(orphan,orphanText);
    now += 10;
    const prepared = await uploads.prepare(target,targetText);
    provider.beforeInspect = async () => {
      const publish = { ...input,expected: 1,version: target,artifact: { ...artifact,revision: 2,latestVersion: 2 },
        key: { id: "4".repeat(64),fingerprint: target.fingerprint },publish: prepared,
        events: [{ ...event("version-two",id),action: "artifact:version" as const,resourceType: "artifact" }] };
      expect(await (await open()).commit(publish)).toBe("committed");
    };
    now += 60001;
    expect(await uploads.cleanup(8,false)).toEqual({ candidates: 2,removed: 1,deferred: 1 });
    expect(await uploads.read(target)).toMatchObject({ status: "available",text: targetText });
    expect((await open()).get(id)?.versions.map(version => version.version)).toEqual([1,2]);

    function fixture(n: number) {
      const source = { kind: "lambda-investigation" as const,executionId: "quota-" + n };
      const id = "artifact-" + fingerprint([owner,source]);
      const provenance = { ...v.provenance,source };
      const version = { ...v,source,provenance,artifactId: id,storageRef: id + "/1",fingerprint: fingerprint([id,v.digest,provenance]) };
      const value = { ...artifact,id };
      return { id,value,version };
    }
    const seed = Array.from({ length: artifactLimits.artifacts-2 },(_,i) => {
      const { id,value,version } = fixture(i);
      return decode("task_artifacts",{ ...owner,id,schemaVersion: 1,value,versions: [version] });
    });
    await f.db.collection("task_artifacts").insertMany(seed);
    const contenders = await Promise.all([1000,1001].map(async n => {
      const { id,value,version } = fixture(n);
      return { repo: await open(),command: { ...input,artifact: value,version,key: { id: fingerprint(n),fingerprint: version.fingerprint },
        events: [{ ...event("quota-"+n,id),action: "artifact:create" as const,resourceType: "artifact" }],publish: await uploads.prepare(version,text) } };
    }));
    expect((await Promise.all(contenders.map(c => c.repo.commit(c.command)))).sort()).toEqual(["committed","full"]);
    expect((await open()).list(owner)).toHaveLength(artifactLimits.artifacts);

    // Two independent staging workers contend for the last bytes in the same private scope.
    const quotaScope = { ...owner,workspaceId: "byte-quota" };
    const remaining = Buffer.byteLength(text);
    const occupied = artifactLimits.totalBytes - remaining;
    const journal = [];
    for (let offset = 0; offset < occupied; offset += artifactLimits.contentBytes) {
      const artifactId = "artifact-" + fingerprint(["seed",offset]);
      const ref = { artifactId,version: 1,storageRef: artifactId + "/1",digest: v.digest,
        size: Math.min(artifactLimits.contentBytes,occupied-offset) };
      journal.push(decode("task_uploads",{ ...quotaScope,id: fingerprint(ref),schemaVersion: 1,
        phase: "ready",epoch: 1,checkAt: timestamp,ref }));
    }
    await f.db.collection("task_uploads").insertMany(journal);
    const byteResults = await Promise.all([f.runtime,reopened].map(async (runtime,i) => {
      const artifactId = "artifact-" + fingerprint(["contender",i]);
      const uploads = new MongoArtifactUploads(runtime,quotaScope,provider,clock,60000);
      const prepare = await uploads.prepare({ artifactId,version: 1,storageRef: artifactId + "/1",digest: v.digest,size: remaining },text);
      return prepare(() => true);
    }));
    expect(byteResults.sort()).toEqual(["committed","full"]);
    await validateRecords(f.db);
  } finally { await reopened.close(); await f.close(); }
}, 90000);
