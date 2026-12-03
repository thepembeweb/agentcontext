import { expect,it,vi } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { MongoPublication } from "@agentcontext/adapters-mongodb";
import { testDatabase,testSettings } from "../../../packages/adapters-mongodb/test/database";
import { bootstrap,latch,options } from "./iam-fixture";
import { login } from "./iam-conformance";
import { client } from "./knowledge-conformance";
import { openDurableIam } from "../src/durable-iam";

async function withReview(work: (ctx: Awaited<ReturnType<typeof reviewFixture>>) => Promise<void>) {
  const f = await testDatabase();
  try {
    await bootstrap(f.runtime);
    const host = await openDurableIam(testSettings(f.database),{ ...options,knowledge: {} });
    try { await work(await reviewFixture(f,host)); } finally { vi.restoreAllMocks(); await host.close(); }
  } finally { await f.close(); }
}
async function reviewFixture(f: Awaited<ReturnType<typeof testDatabase>>,host: Awaited<ReturnType<typeof openDurableIam>>) {
  const headers = await login(host.app),call = client(host.app,headers);
  const ws = apiContract.createWorkspace.responses[201].parse(await call("createWorkspace",{},{
    name: "Policy bounds",type: "knowledge",description: "" },201)).data;
  const p = { id: ws.id };
  if (ws.publicationPolicy !== "allow-owner-self-approval") await call("updateWorkspacePublicationPolicy",p,{
    expectedPolicy: ws.publicationPolicy,policy: "allow-owner-self-approval" });
  const col = apiContract.createCollection.responses[201].parse(await call("createCollection",p,{ name: "Guide",description: "",tags: [] },201)).data;
  const doc = apiContract.createDocument.responses[201].parse(await call("createDocument",p,{ title: "Pilot",slug: "pilot",description: "",tags: [],
    collectionId: col.id,markdown: "Policy",changeSummary: "Initial" },201)).data;
  const review = apiContract.submitPublicationReview.responses[201].parse(await call("submitPublicationReview",{ ...p,documentId: doc.id },{
    expectedRevisionId: doc.currentDraftRevisionId },201)).data;
  return { f,headers,call,ws,p,rp: { ...p,reviewId: review.id } };
}
it("rolls back workspace and organisation policy tightening on the 1,001st approved review",async () => {
  await withReview(async ({ f,call,p,rp }) => {
    await call("approvePublicationReview",rp,{ expectedVersion: 1 });
    const reviews = f.db.collection("knowledge_reviews"),source = (await reviews.findOne({ id: rp.reviewId }))!;
    const { _id: _unused,...template } = source;
    const extra = Array.from({ length: 1000 },(_,i) => {
      const id = "pilot-review-"+i;
      return { ...template,id,value: { ...template.value,id,documentId: "pilot-doc-"+i,revisionId: "pilot-revision-"+i } };
    });
    await reviews.insertMany(extra);
    expect(await reviews.countDocuments({ "value.status": "approved" })).toBe(1001);
    const tables = ["knowledge_reviews","knowledge_approvals","knowledge_receipts","knowledge_publications","iam_workspaces",
      "iam_changes","iam_organisations","iam_receipts","workspace_modes","audit_events"];
    const state = () => Promise.all(tables.map(t => f.db.collection(t).find({},{ projection: { fence: 0 } }).sort({ _id: 1 }).toArray()));
    const before = await state();
    await call("updateWorkspacePublicationPolicy",p,{ expectedPolicy: "allow-owner-self-approval",policy: "require-independent-reviewer" },409);
    expect(await state()).toEqual(before);
    await call("updateOrganisationPublicationPolicy",{},{ expectedRequireIndependentReview: false,requireIndependentReview: true },409);
    expect(await state()).toEqual(before);
  });
},30000);

it("reads actual policy and active owner membership in the review transaction and fences both policy race orders",async () => {
  await withReview(async ({ f,headers,call,p,rp }) => {
    const other = await openDurableIam(testSettings(f.database),{ ...options,knowledge: {} });
    const entered = latch(),resume = latch(),original = MongoPublication.prototype.commitReview;
    const policy = { expectedPolicy: "allow-owner-self-approval",policy: "require-independent-reviewer" };
    try {
      vi.spyOn(MongoPublication.prototype,"commitReview").mockImplementationOnce(async function(this: MongoPublication,c) {
        // Vary only the authoritative fixture fact so each rejection exercises the transaction rule independently of the IAM fence.
        for (const [name,filter,field,from,to] of [
          ["iam_memberships",{ workspaceId: p.id,userId: c.audit.actorId },"role","owner","editor"],
          ["iam_memberships",{ workspaceId: p.id,userId: c.audit.actorId },"status","active","removed"],
          ["iam_workspaces",{ id: p.id },"publicationPolicy","allow-owner-self-approval","require-independent-reviewer"],
          ["iam_organisations",{ id: c.audit.organisationId },"publicationPolicy.requireIndependentReview",false,true]
        ] as const) {
          const table = f.db.collection(name);
          expect((await table.updateOne({ ...filter,[field]: from },{ $set: { [field]: to } })).modifiedCount).toBe(1);
          try {
            expect(await original.call(this,c)).toBe("conflict");
            const inconsistent = structuredClone(c);
            inconsistent.updatedReview.approvals.at(-1)!.selfApproval = false;
            inconsistent.audit.metadata.selfApproval = false;
            expect(await original.call(this,inconsistent)).toBe("conflict");
          } finally { await table.updateOne(filter,{ $set: { [field]: from } }); }
        }
        entered.release(); await resume.wait;
        return original.call(this,c);
      });
      const held = call("approvePublicationReview",rp,{ expectedVersion: 1 },409);
      // Surface fixture or validation failures immediately if admission never reaches the barrier.
      await Promise.race([entered.wait,held.then(() => { throw new Error("Approval ended before the barrier"); })]);
      const remote = client(other.app,headers);
      await remote("updateWorkspacePublicationPolicy",p,policy);
      resume.release(); await held;
      expect(await f.db.collection("knowledge_approvals").countDocuments()).toBe(0);
      const relax = { expectedPolicy: policy.policy,policy: policy.expectedPolicy };
      await remote("updateWorkspacePublicationPolicy",p,relax);
      await call("approvePublicationReview",rp,{ expectedVersion: 1 });
      await remote("updateWorkspacePublicationPolicy",p,policy);
      await remote("updateWorkspacePublicationPolicy",p,relax);
      await call("publishReview",rp,{ expectedVersion: 3 },409);
      expect(await f.db.collection("knowledge_approvals").findOne()).toMatchObject({ value: { invalidatedAt: null },invalidatedAt: expect.any(String) });
      expect(await f.db.collection("knowledge_publications").countDocuments()).toBe(0);
    } finally { resume.release(); await other.close(); }
  });
},30000);
