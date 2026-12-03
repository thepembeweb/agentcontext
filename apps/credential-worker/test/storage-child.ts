import { secretAdministration,secretInspection } from "@agentcontext/adapters-secrets-manager";
import { aws,identities,lifecycle,openChild,value } from "./fixture";

const database = process.argv[2];
if (!database || process.env.AGENTCONTEXT_TEST_STACK !== "m611a") throw Error("Expected disposable test database");
const runtime = await openChild(database), { actor,binding } = identities(database);
const writer = secretAdministration(aws), inspector = secretInspection(aws);
try {
  await lifecycle(runtime).submit(actor,binding,{ connectorId: binding.connectorId,operationId: "crash",expectedRevision: 0,expiresAt: null },
    value(),{ async store(...args) {
      await writer.store(...args);
      process.send?.("stored-before-install");
      await new Promise<void>(() => {});
    } },inspector);
} finally { writer.close(); inspector.close(); await runtime.close(); }
