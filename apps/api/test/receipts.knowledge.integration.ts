import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect,it } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { fingerprint,IamState,KnowledgeRequest,MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { beginRetrievalAttempt } from "../../../packages/adapters-mongodb/src/retrieval-attempt";
import { KnowledgeRows } from "../../../packages/adapters-mongodb/src/knowledge-state";
import { embeddingV1 } from "@agentcontext/domain";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { fixture,identity,options } from "./iam-fixture";
import { login } from "./iam-conformance";
import { client } from "./knowledge-conformance";

it("recovers the exact retry after lost commit acknowledgement and binds historical accounting to its original issue",async () => {
  const f = await fixture();
  const settings = { ...testSettings(f.database),appName: "m67-receipt-ack",retries: 0 };
  const writer = await MongoInfrastructure.open(settings);
  try {
    const headers = await login(f.app), call = client(f.app,headers);
    const ws = apiContract.createWorkspace.responses[201].parse(await call("createWorkspace",{},{
      name: "Receipt accounting",type: "knowledge",description: "" },201)).data.id;
    const actor = await identity(f,headers.cookie,ws);
    const mode = await f.db.collection("workspace_modes").findOne({ workspaceId: ws });
    const revision = await writer.transaction("test-revision",tx => new IamState(tx,actor.organisationId).revision());
    let time = options.clock.now().getTime();
    const request = new KnowledgeRequest(writer,actor,{ now: () => new Date(time) },revision,Number(mode!.authorityRevision),Number(mode!.dependencyRevision),time+60000);
    const gen = fingerprint(["synthetic generation"]), batch = fingerprint([gen,"batch"]), hash = fingerprint(["input"]);
    await request.retrievalTransaction("test-stage",rows => rows.insert("retrieval_generations",{ id: gen,documentId: "doc",revisionId: "rev",
      publicationId: "pub",collectionId: "col",embedding: embeddingV1.version,chunking: "markdown-v1",manifest: [hash],manifestHash: hash,contentHash: hash,
      previous: null,previousRevision: null,createdAt: new Date(time).toISOString(),status: "building",failure: null,reservedMicroUsd: 0 }));
    const command = { id: batch,profile: embeddingV1.version,inputs: [hash],generationId: gen,reservedMicroUsd: 3,kind: "document-embedding" as const };
    const pending = beginRetrievalAttempt(request,command,1000);
    command.inputs[0] = fingerprint(["changed"]);
    const first = await pending;
    const read = (id: string) => writer.transaction("test-receipt",tx => new KnowledgeRows(tx,request.scope).one("retrieval_operations",{ id }));
    const original = (await read(batch))!;
    expect(original.inputs).toEqual([hash]);
    const retryId = fingerprint([batch,"operator-retry"]);
    const retry = { ...command,inputs: [hash],id: retryId };
    await expect(beginRetrievalAttempt(request,retry,1000,original)).rejects.toMatchObject({ code: "conflict" });
    time += 1001;
    await f.db.admin().command({ configureFailPoint: "failCommand",mode: { times: 1 },data: { appName: settings.appName,
      failCommands: ["commitTransaction"],writeConcernError: { code: 64,errmsg: "synthetic lost acknowledgement" },errorLabels: ["UnknownTransactionCommitResult"] } });
    const recovered = await beginRetrievalAttempt(request,retry,1000,original);
    const receipt = (await read(retryId))!;
    expect(recovered.owns(receipt)).toBe(true);
    expect(first.owns(receipt)).toBe(false);
    expect(first.owns({ ...original,sessionId: "changed" })).toBe(false);
    expect(first.owns({ ...original,inputs: retry.inputs.map(() => fingerprint(["different"])) })).toBe(false);
    expect(await f.db.collection("retrieval_generations").findOne({ id: gen })).toMatchObject({ reservedMicroUsd: 6 });
    await call("logout",{},{},204);
    await first.settle(7,false);
    await first.settle(7,false);
    await expect(first.settle(8,false)).rejects.toMatchObject({ code: "conflict" });
    expect(await read(batch)).toMatchObject({ principalId: actor.principalId,tokens: 7,state: "unknown",reservedMicroUsd: 3,estimatedMicroUsd: 1 });
    expect(await read(retryId)).toEqual(receipt);
    expect(await f.db.collection("retrieval_operations").countDocuments(request.scope)).toBe(2);
    expect(await f.db.collection("retrieval_projections").countDocuments(request.scope)).toBe(0);
    const operator = fileURLToPath(new URL("../../../packages/adapters-mongodb/src/operator.ts",import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath,["--import","tsx",operator,"retrieval-status"],{ env: {
      ...process.env,MONGODB_URI: settings.uri,MONGODB_DATABASE: f.database,MONGODB_ENVIRONMENT: "test",M67_APPROVED_DATABASE: f.database,
      M67_ORGANISATION_ID: actor.organisationId,M67_WORKSPACE_ID: actor.workspaceId } });
    const status = JSON.parse(stdout);
    expect(status.receipts).toHaveLength(2);
    expect(status.receipts).toEqual(expect.arrayContaining([expect.objectContaining({ id: retryId,originalId: batch,state: "issued",reservedMicroUsd: 3 }),
      expect.objectContaining({ id: batch,tokens: 7,state: "unknown",estimatedMicroUsd: 1 })]));
    expect(stdout).not.toContain(original.issueDigest);
  } finally {
    await f.db.admin().command({ configureFailPoint: "failCommand",mode: "off" });
    await writer.close(); await f.close();
  }
},30000);
