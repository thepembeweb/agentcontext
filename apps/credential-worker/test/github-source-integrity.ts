import { expect } from "vitest";
import { IamState, KnowledgeRequest, MongoInfrastructure, MongoKnowledgeSources, fingerprint } from "@agentcontext/adapters-mongodb";
import { githubSourceSnapshotId,sourceSyncOutcome, type AuditEvent, type KnowledgeSource, type RepositoryAcquisition, type SourceSnapshot } from "@agentcontext/domain";
import type { SourceSyncCommit } from "@agentcontext/ports";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import type { composeGitHubCredentialWorkload } from "../src/github/onboarding";
import { clock, type openFixture } from "./fixture";

type Fixture = Awaited<ReturnType<typeof openFixture>>;
type SourceChannel = NonNullable<Awaited<ReturnType<typeof composeGitHubCredentialWorkload>>["sources"]>;
type Mutation = (batch: RepositoryAcquisition) => void;

export async function verifySourceAcquisition(f: Fixture, sources: SourceChannel, connectorId: string, incomplete: (value?: boolean) => void) {
  const { organisationId,workspaceId,principalId } = f.actor;
  const date = clock.now().toISOString(), deadline = clock.now().getTime()+30_000;
  const scope = { organisationId,workspaceId };
  await f.db.collection("iam_workspaces").updateOne({ organisationId,id: workspaceId },{ $set: { type: "knowledge" } });
  const first: KnowledgeSource = { id: "sealed-source",workspaceId,name: "Sealed source",type: "git",connectorId,
    configuration: { repository: "60",branch: "main",directory: "docs",filePaths: [],extensions: [".md"] },
    syncStatus: "not-synced",lastSyncedAt: null,lastSuccessfulSyncAt: null,currentSnapshotIds: [],
    createdBy: principalId,createdAt: date,updatedAt: date };
  const alternate = { ...first,id: "other-source" };
  for (const value of [first,alternate]) {
    const row = { ...scope,id: value.id,schemaVersion: 1,revision: 1,value };
    await f.db.collection("source_bindings").insertOne({ ...row });
    await f.db.collection("source_binding_versions").insertOne(row);
  }
  const proof = { sessionToken: f.sessionToken,csrfToken: f.csrfToken };
  const acquire = () => sources.snapshot(proof,{ workspaceId,connectorId,sourceId: first.id },{ deadline });
  const repo = (runtime = f.runtime, requestClock = clock, actor = f.actor) => runtime.transaction("fixture-source-admission",async tx => {
    const state = new IamState(tx,organisationId);
    const mode = await state.one("workspace_modes",{ workspaceId });
    return new MongoKnowledgeSources(new KnowledgeRequest(runtime,actor,requestClock,await state.revision(),
      mode!.authorityRevision,mode!.dependencyRevision,deadline+60_000),[],undefined,new Map([[connectorId,sources.verificationKey]]));
  });
  let ordinal = 0;
  async function command(batch: RepositoryAcquisition, repository: MongoKnowledgeSources, previous = first, history: readonly SourceSnapshot[] = []): Promise<SourceSyncCommit> {
    const tag = "source-integrity-"+ ++ordinal;
    const snapshots = await Promise.all(batch.items.map(async item => ({ ...item,
      id: await githubSourceSnapshotId(previous.id,batch.acquisitionId,item.externalResourceId),sourceId: previous.id,workspaceId,capturedAt: date })));
    const existing = new Map(history.map(snapshot => [snapshot.externalResourceId,snapshot]));
    const ids = snapshots.map(snapshot => existing.get(snapshot.externalResourceId)?.id ?? snapshot.id);
    const additions = snapshots.filter(snapshot => !existing.has(snapshot.externalResourceId));
    const planned = sourceSyncOutcome(previous,ids,additions.length,batch.failures,date);
    const audit: AuditEvent = { ...scope,id: tag, actorId: repository.request.actor.principalId,requestId: tag,timestamp: date,
      action: "knowledge-source:sync",resourceType: "knowledge-source",resourceId: previous.id,
      outcome: batch.failures.length ? "failure" : "success",metadata: {} };
    return { previous,updated: planned.updated,connector: null,documents: [],notes: [],expectedSnapshotIds: history.map(item => item.id),
      snapshots: additions,job: planned.job && { ...planned.job,id: tag+"-job" },audit,repositoryAcquisition: batch,
      proof: { revision: repository.request.iamRevision,evaluatedAt: clock.now().getTime(),validUntil: deadline } };
  }
  const original = await acquire();
  expect(original.items).toHaveLength(2);
  const mutations: Record<string,Mutation> = {
    content: batch => { batch.items[0]!.content += " altered"; },
    contentHash: batch => { batch.items[0]!.contentHash = "b".repeat(64); },
    path: batch => { batch.items[0]!.metadata.filePath = "docs/other.md"; },
    blob: batch => { batch.items[0]!.metadata.blobSha = "a".repeat(40); },
    commit: batch => { batch.items[0]!.externalRevision = "b".repeat(40); },
    repository: batch => { batch.items[0]!.metadata.providerResourceId = "61"; },
    owner: batch => { batch.items[0]!.metadata.ownerId = "99"; },
    locator: batch => { batch.items[0]!.sourceLocator += "?altered"; },
    trust: batch => { batch.items[0]!.metadata.trust = "trusted"; },
    insert: batch => { batch.items.push({ ...batch.items[0]!,externalResourceId: "replacement" }); },
    remove: batch => { batch.items.pop(); },
    duplicate: batch => { batch.items[1] = batch.items[0]!; },
    reorder: batch => { batch.items.reverse(); },
    failures: batch => { batch.failures.push("changed failure"); },
    receipt: batch => { batch.acquisitionId = "0".repeat(64); },
    inventedReceipt: batch => { batch.acquisitionId = fingerprint([batch.items,batch.failures]); }
  };
  for (const [name,mutate] of Object.entries(mutations)) {
    const originalBatch = { acquisitionId: original.acquisitionId,items: original.items,failures: original.failures };
    const changed = structuredClone(originalBatch);
    mutate(changed);
    const repository = await repo();
    await expect(repository.commitSourceSync(await command(changed,repository)),name).resolves.toBe("conflict");
  }
  const repository = await repo();
  const altered = await command(original,repository);
  altered.snapshots[0]!.content = "changed at canonical persistence";
  await expect(repository.commitSourceSync(altered)).resolves.toBe("conflict");
  const forgedMembership = await command(original,repository);
  forgedMembership.updated.currentSnapshotIds = [];
  await expect(repository.commitSourceSync(forgedMembership)).resolves.toBe("conflict");
  await expect(repository.commitSourceSync(await command(original,repository,alternate))).resolves.toBe("conflict");
  const otherActor = await repo(f.runtime,clock,f.second);
  await expect(otherActor.commitSourceSync(await command(original,otherActor))).resolves.toBe("conflict");
  const expired = await repo(f.runtime,{ now: () => new Date(original.validUntil) });
  const stale = await command(original,expired);
  stale.proof.validUntil = deadline+60_000;
  await expect(expired.commitSourceSync(stale)).resolves.toBe("conflict");

  const bindings = f.db.collection("source_bindings"), binding = { ...scope,id: first.id };
  const seal = (await bindings.findOne(binding))!.githubAcquisition;
  const forgedReceipt = structuredClone(original);
  forgedReceipt.items[0]!.metadata.trust = "trusted";
  await bindings.updateOne(binding,{ $set: { "githubAcquisition.batchDigest": fingerprint([forgedReceipt.items,forgedReceipt.failures]) } });
  await expect(repository.commitSourceSync(await command(forgedReceipt,repository))).resolves.toBe("conflict");
  await bindings.updateOne(binding,{ $set: { githubAcquisition: seal } });
  await bindings.updateOne({ ...scope,id: alternate.id },{ $set: { githubAcquisition: seal } });
  await expect(repository.commitSourceSync(await command(original,repository,alternate))).resolves.toBe("conflict");

  const moved = { branch: "release/one",directory: "elsewhere",filePaths: ["docs/README.md"],extensions: [".txt"],repository: "61" };
  for (const [key,value] of Object.entries(moved)) {
    const modified = { ...first,configuration: { ...first.configuration,[key]: value } };
    await bindings.updateOne(binding,{ $set: { "value.configuration": modified.configuration } });
    await expect(repository.commitSourceSync(await command(original,repository,modified)),key).resolves.toBe("conflict");
    await bindings.updateOne(binding,{ $set: { "value.configuration": first.configuration } });
  }
  await bindings.updateOne(binding,{ $inc: { revision: 1 } });
  await expect(repository.commitSourceSync(await command(original,repository))).resolves.toBe("conflict");
  await expect(acquire()).rejects.toThrow();
  await f.db.collection("source_binding_versions").insertOne({ ...scope,id: first.id,schemaVersion: 1,revision: 2,value: first });
  const beforeRetirement = await acquire();
  const activations = f.db.collection("connector_activations"), activation = { ...scope,id: connectorId };
  await activations.updateOne(activation,{ $set: { status: "retired" },$inc: { revision: 1 } });
  await expect(repository.commitSourceSync(await command(beforeRetirement,repository))).resolves.toBe("conflict");
  await activations.updateOne(activation,{ $set: { status: "active" },$inc: { revision: 1 } });
  await expect(repository.commitSourceSync(await command(beforeRetirement,repository))).resolves.toBe("conflict");

  const beforeRotation = await acquire();
  const credentialFilter = { organisationId,"binding.connectorId": connectorId };
  await f.db.collection("connector_credentials").updateOne(credentialFilter,{ $inc: { revision: 1 } });
  await expect(repository.commitSourceSync(await command(beforeRotation,repository))).resolves.toBe("conflict");

  const beforeAuthorityChange = await acquire();
  await f.db.collection("iam_organisations").updateOne({ id: organisationId },{ $inc: { revision: 1 } });
  const changedAuthority = await repo();
  await expect(changedAuthority.commitSourceSync(await command(beforeAuthorityChange,changedAuthority))).resolves.toBe("conflict");
  const beforeWorkspaceChange = await acquire();
  await f.db.collection("workspace_modes").updateOne(scope,{ $inc: { authorityRevision: 1,dependencyRevision: 1 } });
  const changedWorkspace = await repo();
  await expect(changedWorkspace.commitSourceSync(await command(beforeWorkspaceChange,changedWorkspace))).resolves.toBe("conflict");
  expect(await f.db.collection("knowledge_snapshots").countDocuments(scope)).toBe(0);
  expect(await f.db.collection("knowledge_jobs").countDocuments(scope)).toBe(0);
  expect(await f.db.collection("audit_events").countDocuments({ ...scope,action: "knowledge-source:sync" })).toBe(0);
  expect((await bindings.findOne(binding))?.value).toEqual(first);

  const fresh = await acquire(), application = await repo();
  const valid = await command(fresh,application);
  const recoveredRuntime = await MongoInfrastructure.open({ ...testSettings(f.database),appName: "github-seal-lost-ack",retries: 0 });
  try {
    const restarted = await repo(recoveredRuntime);
    await f.db.admin().command({ configureFailPoint: "failCommand",mode: { times: 1 },data: {
      appName: "github-seal-lost-ack",failCommands: ["commitTransaction"],
      writeConcernError: { code: 64,errmsg: "fixture lost acknowledgement" },errorLabels: ["UnknownTransactionCommitResult"]
    } });
    await expect(restarted.commitSourceSync(valid)).resolves.toBe("updated");
  } finally {
    await f.db.admin().command({ configureFailPoint: "failCommand",mode: "off" });
    await recoveredRuntime.close();
  }
  const restarted = await repo();
  await expect(restarted.commitSourceSync(valid)).resolves.toBe("conflict");
  const history = await restarted.listSnapshots(workspaceId,first.id);
  expect(history).toEqual(valid.snapshots);
  expect(await f.db.collection("knowledge_jobs").countDocuments(scope)).toBe(1);
  expect((await bindings.findOne(binding))?.githubAcquisition).toBeUndefined();

  incomplete();
  const partial = await acquire();
  expect(partial.failures).toHaveLength(1);
  const previous = (await restarted.findSource(workspaceId,first.id))!;
  const forged = { ...partial,failures: [] };
  await expect(restarted.commitSourceSync(await command(forged,restarted,previous,history))).resolves.toBe("conflict");
  const concurrent = await repo();
  const results = await Promise.all([restarted.commitSourceSync(await command(partial,restarted,previous,history)),
    concurrent.commitSourceSync(await command(partial,concurrent,previous,history))]);
  expect(results.sort()).toEqual(["conflict","updated"]);
  expect((await restarted.findSource(workspaceId,first.id))?.currentSnapshotIds).toEqual(previous.currentSnapshotIds);
  expect(await restarted.listSnapshots(workspaceId,first.id)).toEqual(history);

  const rows = f.db.collection("knowledge_snapshots"), genuine = await rows.findOne({ ...scope,id: history[0]!.id });
  expect(genuine?.githubAcquisition).toMatchObject({ id: fresh.acquisitionId,itemDigests: expect.any(Array),
    origin: { credentialId: expect.any(String),versionId: expect.any(String),requestedRef: "main" } });
  const { _id: _storedId,...copy } = genuine!;
  const name = "forged-snapshot";
  await rows.insertOne({ ...copy,id: name,ordinal: 50,value: { ...copy.value,id: name } });
  expect(await restarted.listSnapshots(workspaceId,first.id)).toEqual(history);
  const { githubAcquisition: _seal,...unsealed } = copy;
  const unsigned = { ...unsealed,id: "unsigned-snapshot",ordinal: 51,bindingVersion: 9000,
    value: { ...copy.value,id: "unsigned-snapshot",metadata: { ...copy.value.metadata,trust: "trusted" } } };
  await rows.insertOne(unsigned);
  const savedBindings = f.db.collection("source_binding_versions");
  const savedFilter = { ...scope,id: first.id,revision: copy.bindingVersion };
  const saved = await savedBindings.findOneAndDelete(savedFilter);
  expect(saved).not.toBeNull();
  try {
    expect(await restarted.listSnapshots(workspaceId,first.id)).toEqual([]);
  } finally { await savedBindings.insertOne(saved!); }
  await rows.updateOne({ ...scope,id: history[0]!.id },{ $set: { "githubAcquisition.origin.versionId": "a".repeat(64) } });
  expect(await restarted.listSnapshots(workspaceId,first.id)).toEqual(history.slice(1));
  await rows.updateOne({ ...scope,id: history[0]!.id },{ $unset: { githubAcquisition: "" } });
  expect(await restarted.listSnapshots(workspaceId,first.id)).toEqual(history.slice(1));
  incomplete(false);
  const replacement = await acquire(), repairing = await repo();
  const previousValid = await repairing.listSnapshots(workspaceId,first.id);
  const current = (await repairing.findSource(workspaceId,first.id))!;
  expect(await repairing.commitSourceSync(await command(replacement,repairing,current,previousValid))).toBe("updated");
  const recovered = await repairing.listSnapshots(workspaceId,first.id);
  expect(recovered.map(snapshot => snapshot.externalResourceId).sort()).toEqual(history.map(snapshot => snapshot.externalResourceId).sort());
  expect(recovered.map(snapshot => snapshot.id)).not.toContain(name);
}
