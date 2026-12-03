import { secretAdministration,secretInspection } from "@agentcontext/adapters-secrets-manager";
import { aws,crashMaterial,identities,lifecycle,openChild } from "./fixture";

const [database,cut] = process.argv.slice(2);
if (!database || process.env.AGENTCONTEXT_TEST_STACK !== "m611a") throw Error("Expected disposable test database");
const runtime = await openChild(database), { actor,binding } = identities(database);
const writer = secretAdministration(aws), inspector = secretInspection(aws);
async function barrier(stage: string) {
  if (stage !== cut) return;
  process.send?.(stage);
  await new Promise<void>(() => {});
}
try {
  await lifecycle(runtime).submit(actor,binding,{ connectorId: binding.connectorId,operationId: "crash",expectedRevision: 0,expiresAt: null },
    crashMaterial(database),{ async store(...args) {
      await barrier("before-storage");
      await writer.store(...args);
      await barrier("after-storage");
    } },{ async inspect(ref) {
      const result = await inspector.inspect(ref);
      await barrier("before-install");
      return result;
    } });
  await barrier("after-commit");
} finally { writer.close(); inspector.close(); await runtime.close(); }
