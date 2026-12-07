import { createHash, randomBytes } from "node:crypto";
import { expect } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { openDurableIam } from "../../api/src/durable-iam";
import { client } from "../../api/test/knowledge-conformance";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import type { composeGitHubCredentialWorkload } from "../src/github/onboarding";
import { clock, type openFixture } from "./fixture";
import { fixtureCommit } from "./github-read-fixture";

type Fixture = Awaited<ReturnType<typeof openFixture>>;
type SourceChannel = NonNullable<Awaited<ReturnType<typeof composeGitHubCredentialWorkload>>["sources"]>;

export async function publishGitHubFixture(f: Fixture, sources: SourceChannel, connectorId: string, personal: boolean,
  providerRequests: () => number) {
  const { organisationId, workspaceId } = f.actor;
  await f.db.collection("iam_workspaces").updateOne({ organisationId, id: workspaceId }, { $set: {
    type: "knowledge", ...(personal && { publicationPolicy: "allow-owner-self-approval" })
  } });
  if (personal) await f.db.collection("iam_organisations").updateOne({ id: organisationId }, {
    $set: { "publicationPolicy.requireIndependentReview": false }
  });
  let sequence = 0;
  const server = await openDurableIam(testSettings(f.database), {
    organisationId, origin: "http://127.0.0.1:3000", clock,
    ids: { next: prefix => prefix+"-publication-"+ ++sequence },
    knowledge: { canonicalGitHubSources: { workspaceId,verificationKey: sources.verificationKey,inventory: sources.inventory,snapshot: sources.snapshot } }
  });
  try {
    const maker = client(server.app, { cookie: "agentcontext_session="+f.sessionToken, "x-csrf-token": f.csrfToken });
    const reviewer = personal ? maker : await reviewerClient(f, server.app);
    const p = { id: workspaceId };
    const beforeInventory = providerRequests();
    const visible = apiContract.listConnectors.responses[200].parse(await maker("listConnectors",p)).data;
    expect(visible).toEqual([expect.objectContaining({ id: connectorId,status: "active",provider: "github" })]);
    expect(providerRequests()).toBe(beforeInventory);
    const source = apiContract.createSource.responses[201].parse(await maker("createSource", p, {
      name: "Repository docs", type: "git", connectorId,
      configuration: { repository: "60", branch: "main", directory: "docs", filePaths: [], extensions: [".md"] }
    }, 201)).data;
    const sp = { ...p, sourceId: source.id };
    const requestsBeforeSync = providerRequests(), started = performance.now();
    const sync = apiContract.syncSource.responses[200].parse(await maker("syncSource", sp, {})).data;
    expect(sync.outcome).toBe("created");
    const requestsAfterSync = providerRequests(), elapsed = Math.round(performance.now()-started);
    const persisted = apiContract.listSourceSnapshots.responses[200].parse(await maker("listSourceSnapshots", sp)).data;
    const targets = ["README.md", "notes.md"].map(file => "https://github.com/team/repo60/blob/"+fixtureCommit+"/docs/"+file);
    expect(persisted.map(row => [row.externalRevision, row.sourceLocator]).sort()).toEqual(targets.map(url => [fixtureCommit, url]));
    expect(persisted.every(row => row.metadata.providerResourceId === "60")).toBe(true);
    const jobId = sync.job!.id;
    await maker("runIngestionJob", { ...p, jobId }, {});
    const collection = apiContract.createCollection.responses[201].parse(await maker("createCollection", p, {
      name: "Repository evidence", description: "", tags: []
    }, 201)).data;
    const session = apiContract.createRefinementSession.responses[201].parse(await maker("createRefinementSession", p, {
      ingestionJobId: jobId, title: "Architecture evidence", objective: "Record the repository architecture"
    }, 201)).data;
    const params = { ...p, sessionId: session.session.id };
    const generated = apiContract.generateRefinementDraft.responses[200].parse(await maker("generateRefinementDraft", params, {
      expectedVersion: session.version
    })).data;
    const reviewed = apiContract.reviewRefinementDraft.responses[200].parse(await maker("reviewRefinementDraft", params, {
      expectedVersion: generated.version
    })).data;
    const converted = apiContract.convertRefinementSession.responses[201].parse(await maker("convertRefinementSession", params, {
      collectionId: collection.id, title: "Architecture evidence", slug: "architecture-evidence", description: "", tags: [],
      changeSummary: "Review repository evidence", expectedVersion: reviewed.version
    }, 201)).data;
    const review = apiContract.submitPublicationReview.responses[201].parse(await maker("submitPublicationReview", {
      ...p, documentId: converted.id
    }, { expectedRevisionId: converted.currentDraftRevisionId }, 201)).data;
    const rp = { ...p, reviewId: review.id };
    const approval = apiContract.approvePublicationReview.responses[200].parse(await reviewer("approvePublicationReview", rp, {
      expectedVersion: review.version
    })).data;
    await maker("publishReview", rp, { expectedVersion: approval.version });
    const search = apiContract.searchKnowledge.responses[200].parse(await maker("searchKnowledge", p, {
      query: "architecture", strategy: "lexical", topK: 4
    })).data;
    const cited = search.find(match => match.citation.documentId === converted.id)?.citation;
    expect(cited).toBeDefined();
    const cp = { ...p, documentId: converted.id, revisionId: cited!.revisionId, chunkId: cited!.chunkId };
    const citation = apiContract.getCitation.responses[200].parse(await maker("getCitation", cp)).data;
    expect(citation).toEqual(cited);
    const provenance = citation.provenance.filter(entry => entry.type === "source").map(entry => entry.referenceId);
    expect(provenance.sort()).toEqual(persisted.map(snapshot => snapshot.id).sort());
    const origin = apiContract.getRefinementSession.responses[200].parse(await maker("getRefinementSession", params)).data;
    expect(origin.source.sources.map(entry => entry.sourceLocator).sort()).toEqual(targets);
    for (const entry of origin.evidence) if (entry.type === "source") {
      expect(persisted.find(snapshot => snapshot.id === entry.sourceSnapshotId)?.sourceLocator).toBe(entry.sourceLocator);
      expect(entry.sourceRevision).toBe(fixtureCommit);
    }
    const snapshotRows = f.db.collection("knowledge_snapshots");
    const originalSnapshot = await snapshotRows.findOne({ organisationId,workspaceId,id: persisted[0]!.id });
    const { _id: _snapshotId,...copy } = originalSnapshot!;
    const forgedId = "copy-of-protected-snapshot";
    await snapshotRows.insertOne({ ...copy,id: forgedId,ordinal: 50,value: { ...copy.value,id: forgedId } });
    const jobs = f.db.collection("knowledge_jobs"), jobFilter = { organisationId,workspaceId,id: jobId };
    const before = (await jobs.findOne(jobFilter))!.value.snapshotIds as string[];
    await jobs.updateOne(jobFilter,{ $set: { "value.snapshotIds": before.map(id => id === persisted[0]!.id ? forgedId : id) } });
    await maker("getCitation",cp,undefined,404);
    await jobs.updateOne(jobFilter,{ $set: { "value.snapshotIds": before } });
    expect(apiContract.getCitation.responses[200].parse(await maker("getCitation",cp)).data).toEqual(cited);
    expect(providerRequests()).toBe(requestsAfterSync);
    const ingest = { ms: elapsed, requests: requestsAfterSync-requestsBeforeSync,
      files: persisted.length, bytes: persisted.reduce((total, item) => total+Buffer.byteLength(item.content), 0),
      documentId: converted.id, revisionId: citation.revisionId, chunkId: citation.chunkId };
    await f.db.collection("connector_activations").updateOne({ organisationId, workspaceId, id: connectorId }, {
      $set: { status: "retired" }
    });
    await maker("getCitation", cp, undefined, 404);
    expect(apiContract.listConnectors.responses[200].parse(await maker("listConnectors",p)).data).toEqual([]);
    expect(providerRequests()).toBe(requestsAfterSync);
    return { binding: { workspaceId, connectorId, sourceId: source.id }, ingest };
  } finally {
    await server.close();
  }
}

async function reviewerClient(f: Fixture, app: Parameters<typeof client>[0]) {
  const session = randomBytes(32).toString("base64url"), csrf = randomBytes(32).toString("base64url");
  const hash = (value: string) => createHash("sha256").update(value).digest("base64url");
  await f.db.collection("iam_sessions").updateOne({ organisationId: f.actor.organisationId, id: f.second.sessionId }, {
    $set: { secretHash: hash(session), csrfSecretHash: hash(csrf) }
  });
  return client(app, { cookie: "agentcontext_session="+session, "x-csrf-token": csrf });
}
