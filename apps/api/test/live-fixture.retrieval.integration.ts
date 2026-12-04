import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import { applyMigrations,MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { openDurableIam } from "../src/durable-iam";
import { bootstrap,options } from "./iam-fixture";
import { publishJournal } from "./knowledge-conformance";
import { localSearchSettings } from "./retrieval-fixture";

it("prepares only the approved Journal publication before the live provider test",async () => {
  const config = localSearchSettings("ac_m67_test_"+randomUUID().replaceAll("-",""));
  const runtime = await MongoInfrastructure.open(config);
  try {
    await applyMigrations(runtime,options.clock);
    await bootstrap(runtime);
    const legacy = await openDurableIam(config,{ ...options,knowledge: {} });
    const journal = await publishJournal(legacy.app).finally(() => legacy.close());
    expect(journal.citation.revisionId).toBe(journal.cp.revisionId);
    const expected = { knowledge_documents: 1,knowledge_publications: 1,knowledge_chunks: 2,
      knowledge_refineries: 0,knowledge_runs: 0,retrieval_operations: 0 };
    for (const [name,count] of Object.entries(expected)) {
      expect(await runtime.db.collection(name).countDocuments({}),name).toBe(count);
    }
  } finally {
    try { await runtime.db.dropDatabase(); } finally { await runtime.close(); }
  }
},60_000);
