import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { IamState, MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { openDurableIam } from "../src/durable-iam";
import { importOwner } from "../src/iam-operator";

const [database,org,command,arg] = process.argv.slice(2);
if (!database || !org) throw new Error("Missing test configuration");
const config = testSettings(database);
if (command === "serve") {
  const host = await openDurableIam(config,{ organisationId: org,origin: "http://127.0.0.1" });
  const address = await host.app.listen({ port: 0,host: "127.0.0.1" });
  process.send?.(address);
  process.once("disconnect",() => { void host.close(); });
} else {
  const runtime = await MongoInfrastructure.open(config);
  try {
    if (command === "import" && arg) process.send?.(await importOwner(runtime,org,arg));
    else if (command === "history") {
      const changes = await runtime.transaction("test-restart-history",tx => new IamState(tx,org).list("iam_changes",{}));
      process.send?.(changes.map(c => ({ operation: c.operation,principalId: c.principalId,sessionId: c.sessionId,revision: c.revision })));
    } else throw new Error("Unsupported test operation");
  } finally { await runtime.close(); process.disconnect?.(); }
}
