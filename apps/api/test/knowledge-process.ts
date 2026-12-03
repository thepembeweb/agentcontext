import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { actor,clock } from "../../../packages/adapters-mongodb/test/fixtures";
import { openDurableIam } from "../src/durable-iam";

// Only the child-process fixture supports parking at this checkpoint. The parent terminates this PID.
if (process.argv[3] === "hold-extraction") {
  const { MongoKnowledgeSources } = await import("@agentcontext/adapters-mongodb");
  const admit = MongoKnowledgeSources.prototype.resumeProcessing;
  MongoKnowledgeSources.prototype.resumeProcessing = async function(...args) {
    await admit.apply(this,args);
    process.send?.({ extracting: args[0].id });
    await new Promise<void>(() => {});
  };
}
const host = await openDurableIam(testSettings(process.argv[2] ?? ""),{
  organisationId: actor.organisationId,clock,origin: "http://127.0.0.1",knowledge: {}
});
process.send?.(await host.app.listen({ host: "127.0.0.1",port: 0 }));
process.once("disconnect",() => { void host.close(); });
