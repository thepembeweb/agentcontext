import { expect,it,vi } from "vitest";
import { KnowledgeRequest,PersistenceError } from "@agentcontext/adapters-mongodb";
import { testDatabase,testSettings } from "../../../packages/adapters-mongodb/test/database";
import { bootstrap,options } from "./iam-fixture";
import { knowledgeConformance } from "./knowledge-conformance";
import { openDurableIam } from "../src/durable-iam";

it("rolls back composite installations before audit and pins caller-owned commands across asynchronous writes",async () => {
  const f = await testDatabase();
  try {
    await bootstrap(f.runtime);
    const host = await openDurableIam(testSettings(f.database),{ ...options,knowledge: {} });
    const original = KnowledgeRequest.prototype.commit;
    const checked = new Set<string>();
    const relevant = ["draft-create","draft-save","source-sync","job-update","refinery-convert","review","index-activate","dataset-version","evaluation-run"];
    const tables = (await f.db.listCollections().toArray()).map(c => c.name).filter(name => name.startsWith("knowledge_") ||
      ["source_bindings","source_binding_versions","workspace_modes","audit_events"].includes(name));
    const state = () => Promise.all(tables.map(name => f.db.collection(name).find({}).sort({ _id: 1 }).toArray()));
    const intercept = vi.spyOn(KnowledgeRequest.prototype,"commit").mockImplementation(async function(this: KnowledgeRequest,...args) {
      const [action,input,events,proof,success,install,result] = args;
      const composite = relevant.includes(action) && !checked.has(action) &&
        (action !== "job-update" || (input && typeof input === "object" && "output" in input && input.output)) &&
        (action !== "review" || (input && typeof input === "object" && "publication" in input && input.publication));
      if (!composite) return original.apply(this,args);
      checked.add(action);
      const before = await state();
      const rolledBack = await original.call(this,action,input,events,proof,success,async (rows,cmd) => {
        await install(rows,cmd);
        throw new PersistenceError("conflict");
      },result);
      expect(rolledBack).toBe("conflict");
      expect(await state(),action).toEqual(before);
      const caller = structuredClone(input);
      const audit = structuredClone([...events]);
      const pending = original.call(this,action,caller,audit,proof,success,install,result);
      if (caller && typeof caller === "object") {
        for (const key of Object.keys(caller)) Reflect.set(caller,key,"foreign-workspace");
      }
      for (const event of audit) event.actorId = "other-principal";
      return pending;
    });
    try { await knowledgeConformance(host.app); expect([...checked].sort()).toEqual(relevant.sort()); }
    finally { intercept.mockRestore(); await host.close(); }
  } finally { await f.close(); }
},60000);
