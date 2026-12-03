import { expect,it,vi } from "vitest";
import { MongoPublication } from "@agentcontext/adapters-mongodb";
import { testDatabase,testSettings } from "../../../packages/adapters-mongodb/test/database";
import { openDurableIam } from "../src/durable-iam";
import { bootstrap,options } from "./iam-fixture";
import { checkReviewCommand,publicationJourney } from "./publication-transition-conformance";

it("rejects incompatible review commands before any MongoDB effect and accepts their canonical counterparts",async () => {
  const f = await testDatabase();
  try {
    await bootstrap(f.runtime);
    const host = await openDurableIam(testSettings(f.database),{ ...options,knowledge: {} });
    const tables = ["knowledge_documents","knowledge_revisions","knowledge_reviews","knowledge_approvals","knowledge_publications",
      "knowledge_chunks","knowledge_generations","knowledge_receipts","audit_events","workspace_modes"];
    const snapshot = () => Promise.all(tables.map(name => f.db.collection(name).find().sort({ _id: 1 }).toArray()));
    const original = MongoPublication.prototype.commitReview;
    const check = vi.spyOn(MongoPublication.prototype,"commitReview").mockImplementation(function(this: MongoPublication,input) {
      return checkReviewCommand(input,c => original.call(this,c),async () => {
        const rows = await snapshot();
        if (input.audit.action === "publication:publish")
          console.info("Publication rejection snapshot",Object.fromEntries(tables.map((name,i) => [name,rows[i]!.length])));
        return rows;
      });
    });
    try {
      await publicationJourney(host.app);
      expect(check).toHaveBeenCalledTimes(6);
      const counts = await Promise.all(tables.slice(0,-1).map(t => f.db.collection(t).countDocuments()));
      console.info("Publication conformance counts",Object.fromEntries(tables.slice(0,-1).map((t,i) => [t,counts[i]])));
      expect(counts).toEqual([2,2,2,2,1,1,1,11,19]);
      expect(await f.db.collection("knowledge_documents").countDocuments({ "value.searchableRevisionId": { $ne: null } })).toBe(1);
      expect(await f.db.collection("knowledge_approvals").countDocuments({ invalidatedAt: { $ne: null } })).toBe(1);
      expect(await f.db.collection("audit_events").countDocuments({ outcome: "success" })).toBe(19);
    } finally { check.mockRestore(); await host.close(); }
  } finally { await f.close(); }
},60000);
