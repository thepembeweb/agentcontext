import { expect,it,vi } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { KnowledgeRequest,MongoPublication } from "@agentcontext/adapters-mongodb";
import { clock } from "../../../packages/adapters-mongodb/test/fixtures";
import { testDatabase,testSettings } from "../../../packages/adapters-mongodb/test/database";
import { bootstrap,counts,latch,options } from "./iam-fixture";
import { credentials,login } from "./iam-conformance";
import { client } from "./knowledge-conformance";
import { openDurableIam } from "../src/durable-iam";

it("rechecks independent reviewer expiry at commit and originating note access after a restart",async () => {
  const f = await testDatabase();
  try {
    await bootstrap(f.runtime);
    const config = testSettings(f.database);
    let now = clock.now().getTime();
    const settings = { ...options,clock: { now: () => new Date(now) },knowledge: {} };
    const host = await openDurableIam(config,settings);
    try {
      const headers = await login(host.app),call = client(host.app,headers);
      const ws = apiContract.createWorkspace.responses[201].parse(await call("createWorkspace",{},{
        type: "knowledge",name: "Independent",description: "" },201)).data;
      const p = { id: ws.id };
      if (ws.publicationPolicy !== "require-independent-reviewer") await call("updateWorkspacePublicationPolicy",p,{
        expectedPolicy: ws.publicationPolicy,policy: "require-independent-reviewer" });
      const added = apiContract.addMember.responses[201].parse(await call("addMember",p,{ email: "reviewer@example.test",role: "editor" },201)).data;
      const temp = await login(host.app,added.user.email,added.temporaryPassword!);
      const rotated = await host.app.inject({ method: "POST",url: apiContract.changePassword.path,headers: temp,
        payload: { currentPassword: added.temporaryPassword,newPassword: "Synthetic-reviewer-password" } });
      expect(rotated.statusCode).toBe(200);
      const reviewerHeaders = credentials(rotated),reviewer = client(host.app,reviewerHeaders);
      const col = apiContract.createCollection.responses[201].parse(await call("createCollection",p,{ name: "Orders",description: "",tags: [] },201)).data;
      const note = apiContract.createQuickNote.responses[201].parse(await call("createQuickNote",p,{
        title: "Ordering",content: "Preserve ordering",tags: [] },201)).data;
      const doc = apiContract.promoteQuickNote.responses[201].parse(await call("promoteQuickNote",{ ...p,noteId: note.id },{
        collectionId: col.id,slug: "ordering",expectedVersion: 1 },201)).data;
      const expiresAt = now+5000,subject = { subjectType: "user",subjectId: added.user.id };
      await call("createResourceGrant",p,{ ...subject,resourceType: "knowledge-document",resourceId: doc.id,
        actions: ["knowledge:publish"],effect: "allow",expiresAt: new Date(expiresAt).toISOString() },201);
      const review = apiContract.submitPublicationReview.responses[201].parse(await call("submitPublicationReview",{ ...p,documentId: doc.id },{
        expectedRevisionId: doc.currentDraftRevisionId },201)).data;
      const rp = { ...p,reviewId: review.id };
      const reviewWrite = MongoPublication.prototype.commitReview;
      vi.spyOn(MongoPublication.prototype,"commitReview").mockImplementationOnce(async function(this: MongoPublication,c) {
        const inconsistent = structuredClone(c);
        inconsistent.updatedReview.approvals.at(-1)!.selfApproval = true;
        inconsistent.audit.metadata.selfApproval = true;
        expect(await reviewWrite.call(this,inconsistent)).toBe("conflict");
        return reviewWrite.call(this,c);
      });
      await reviewer("approvePublicationReview",rp,{ expectedVersion: 1 });
      const entered = latch(),resume = latch(),commit = KnowledgeRequest.prototype.commit;
      vi.spyOn(KnowledgeRequest.prototype,"commit").mockImplementationOnce(async function(this: KnowledgeRequest,...args) {
        entered.release(); await resume.wait; return commit.apply(this,args);
      });
      const expires = host.app.inject({ method: "POST",url: apiContract.publishReview.path.replace(":id",p.id).replace(":reviewId",review.id),
        headers,payload: { expectedVersion: 2 } }).then(response => response.statusCode);
      try { await entered.wait; now = expiresAt; } finally { resume.release(); }
      expect(await expires).toBe(404);
      await counts(f,{ knowledge_approvals: 1,knowledge_publications: 0,knowledge_chunks: 0 });
      await call("publishReview",rp,{ expectedVersion: 2 },409);
      await call("createResourceGrant",p,{ ...subject,resourceType: "knowledge-collection",resourceId: col.id,
        actions: ["knowledge:publish"],effect: "allow",expiresAt: null },201);
      await reviewer("approvePublicationReview",rp,{ expectedVersion: 3 });
      const deny = apiContract.createResourceGrant.responses[201].parse(await call("createResourceGrant",p,{ ...subject,
        resourceType: "quick-note",resourceId: note.id,actions: ["knowledge:read"],effect: "deny",expiresAt: null },201)).data;
      await host.close();
      const next = await openDurableIam(config,settings);
      try {
        const owner = client(next.app,headers);
        await owner("publishReview",rp,{ expectedVersion: 4 },409);
        expect(await f.db.collection("knowledge_approvals").countDocuments({ "value.invalidatedAt": null,invalidatedAt: { $ne: null } })).toBe(2);
        await counts(f,{ knowledge_publications: 0,knowledge_generations: 0 });
        await owner("deleteResourceGrant",{ ...p,grantId: deny.id },undefined,204);
        await client(next.app,reviewerHeaders)("approvePublicationReview",rp,{ expectedVersion: 5 });
        await owner("publishReview",rp,{ expectedVersion: 6 });
        expect(await f.db.collection("knowledge_publications").findOne({})).toMatchObject({ value: { approvedBy: added.user.id,
          publishedBy: doc.createdBy,revisionId: doc.currentDraftRevisionId } });
      } finally { await next.close(); }
    } finally { vi.restoreAllMocks(); await host.close(); }
  } finally { await f.close(); }
},30000);
