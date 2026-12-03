import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { actor,clock } from "../../../packages/adapters-mongodb/test/fixtures";
import { openDurableIam } from "../src/durable-iam";

const host = await openDurableIam(testSettings(process.argv[2] ?? ""),{
  organisationId: actor.organisationId,clock,origin: "http://127.0.0.1",knowledge: {}
});
process.send?.(await host.app.listen({ host: "127.0.0.1",port: 0 }));
process.once("disconnect",() => { void host.close(); });
