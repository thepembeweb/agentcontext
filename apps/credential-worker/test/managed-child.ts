import { secretAdministration,secretInspection } from "@agentcontext/adapters-secrets-manager";
import { PersistenceError } from "@agentcontext/adapters-mongodb";
import { aws,identities,lifecycle,openChild,value } from "./fixture";

const [database,workspaceId,command,operation,revision] = process.argv.slice(2);
if (!database || !workspaceId || !operation || !revision) throw Error("Missing test operation");
const runtime = await openChild(database);
try {
  const service = lifecycle(runtime),{ binding,actor: base } = identities(database),actor = { ...base,workspaceId };
  if (command === "activate") await service.activate(actor,binding,operation);
  else if (command === "revoke") await service.revoke(actor,binding,Number(revision),operation);
  else if (command === "recover") {
    const inspector = secretInspection(aws);
    try { if (await service.reconcile(actor,binding,operation,inspector) !== "stored") throw Error("Unexpected recovery"); }
    finally { inspector.close(); }
  } else if (command === "interrupt-storage") {
    const writer = secretAdministration(aws),inspector = secretInspection(aws);
    try {
      await service.submit(actor,binding,{ connectorId: binding.connectorId,expectedRevision: Number(revision),operationId: operation,expiresAt: null },
        value(),{ async store(...args) {
          await writer.store(...args);
          process.send?.("provider-stored");
          await new Promise<never>(() => {});
        } },inspector);
    } finally { writer.close(); inspector.close(); }
  } else throw Error("Unknown test operation");
} catch (error) {
  if (!(error instanceof PersistenceError) || error.code !== "conflict") throw error;
  process.exitCode = 23;
} finally { await runtime.close(); }
