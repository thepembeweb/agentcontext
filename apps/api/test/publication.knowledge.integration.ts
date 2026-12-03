import { expect,it } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { openDurableIam } from "../src/durable-iam";
import { bootstrap,counts,options } from "./iam-fixture";
import { login } from "./iam-conformance";
import { client } from "./knowledge-conformance";
import { testDatabase,testSettings } from "../../../packages/adapters-mongodb/test/database";

it("invalidates self approval, retains the prior index on replacement failure and refuses an incomplete staged generation",async () => {
  const f = await testDatabase();
  try {
    await bootstrap(f.runtime);
    let block = false;
    const host = await openDurableIam(testSettings(f.database),{ ...options,knowledge: { failIndex: () => block } });
    try {
      const headers = await login(host.app),call = client(host.app,headers);
      const ws = apiContract.createWorkspace.responses[201].parse(await call("createWorkspace",{},{
        type: "knowledge",name: "Policy",description: "",connectorAccessMode: "independent" },201)).data;
      const p = { id: ws.id };
      if (ws.publicationPolicy !== "allow-owner-self-approval") await call("updateWorkspacePublicationPolicy",p,{
        expectedPolicy: ws.publicationPolicy,policy: "allow-owner-self-approval" });
      const collection = apiContract.createCollection.responses[201].parse(await call("createCollection",p,{ name: "Guides",description: "",tags: [] },201)).data;
      const input = { title: "Order",description: "",tags: [],slug: "order",markdown: "Ordering protocol original",changeSummary: "Explanation" };
      const doc = apiContract.createDocument.responses[201].parse(await call("createDocument",p,{ ...input,collectionId: collection.id },201)).data;
      const d = { ...p,documentId: doc.id };
      const approve = async (revisionId: string) => {
        const review = apiContract.submitPublicationReview.responses[201].parse(await call("submitPublicationReview",d,{ expectedRevisionId: revisionId },201)).data;
        const rp = { ...p,reviewId: review.id };
        await call("approvePublicationReview",rp,{ expectedVersion: 1 });
        return rp;
      };
      const first = await approve(doc.currentDraftRevisionId!);
      await call("updateWorkspacePublicationPolicy",p,{ expectedPolicy: "allow-owner-self-approval",policy: "require-independent-reviewer" });
      await call("updateWorkspacePublicationPolicy",p,{ expectedPolicy: "require-independent-reviewer",policy: "allow-owner-self-approval" });
      await call("publishReview",first,{ expectedVersion: 2 },409);
      const invalid = await f.db.collection("knowledge_approvals").findOne({ reviewId: first.reviewId });
      expect(invalid).toMatchObject({ value: { invalidatedAt: null },invalidatedAt: expect.any(String) });
      await call("approvePublicationReview",first,{ expectedVersion: 3 });
      await call("publishReview",first,{ expectedVersion: 4 });
      const search = async () => apiContract.searchKnowledge.responses[200].parse(await call("searchKnowledge",p,{ query: "Ordering",strategy: "lexical" })).data;
      const old = (await search())[0]!.citation;
      const updated = apiContract.saveDocument.responses[200].parse(await call("saveDocument",d,{ ...input,markdown: "Ordering protocol replacement",
        expectedRevisionId: doc.currentDraftRevisionId })).data;
      const second = await approve(updated.currentDraftRevisionId!);
      block = true;
      await call("publishReview",second,{ expectedVersion: 2 });
      expect((await search())[0]!.citation).toEqual(old);
      const history = apiContract.listDocumentPublications.responses[200].parse(await call("listDocumentPublications",d)).data;
      const candidate = history.find(pub => pub.revisionId === updated.currentDraftRevisionId)!;
      expect(candidate.indexingStatus).toBe("failed");
      block = false;
      const retry = { ...d,publicationId: candidate.id };
      // Fault at the last write in activation. The preceding staging transaction survives.
      await f.db.command({ collMod: "knowledge_documents",validator: { "value.searchableRevisionId": { $ne: candidate.revisionId } } });
      const response = await host.app.inject({ method: "POST",url: apiContract.retryPublicationIndexing.path.replace(":id",p.id)
        .replace(":documentId",doc.id).replace(":publicationId",candidate.id),headers,payload: {} });
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      await f.db.command({ collMod: "knowledge_documents",validator: {} });
      expect((await search())[0]!.citation).toEqual(old);
      const chunkTable = f.db.collection("knowledge_chunks");
      const chunk = await chunkTable.findOne({ "value.publicationId": candidate.id });
      expect(chunk).toBeTruthy();
      await chunkTable.deleteOne({ _id: chunk!._id });
      await call("retryPublicationIndexing",retry,{},409);
      expect((await search())[0]!.citation).toEqual(old);
      await call("retryPublicationIndexing",retry,{});
      expect((await search())[0]!.citation.revisionId).toBe(updated.currentDraftRevisionId);
      expect(apiContract.getCitation.responses[200].parse(await call("getCitation",{ ...d,revisionId: old.revisionId,chunkId: old.chunkId })).data).toEqual(old);
      expect(await f.db.collection("knowledge_generations").countDocuments({ status: "active" })).toBe(1);
      await counts(f,{ knowledge_publications: 2,knowledge_approvals: 3,knowledge_chunks: 2,knowledge_generations: 4 });
    } finally { await host.close(); }
  } finally { await f.close(); }
},30000);
