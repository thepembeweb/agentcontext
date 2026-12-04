import { expect, it } from "vitest";
import { migrationStatus, prepareTaskIntegrationSchema, verifyFoundation } from "@agentcontext/adapters-mongodb";
import { awsSetupInput, awsSetupService } from "./aws-setup-fixture";
import { openFixture } from "./fixture";

it("preserves a pending AWS installation, credential records and published registry while staging task indexes", async () => {
  const f = await openFixture();
  try {
    const { setup } = await awsSetupService(f.runtime);
    const original = await setup.create(f.actor,awsSetupInput);
    const registry = await migrationStatus(f.db);
    expect(registry?.applied).toHaveLength(9);
    expect(original.status).toBe("pending_setup");
    const tables = ["aws_connector_setups","connector_credentials","connector_credential_versions","connector_credential_operations","audit_events"];
    const snapshot = () => Promise.all(tables.map(name => f.db.collection(name).find().sort({ _id: 1 }).toArray()));
    const before = await snapshot();
    const setupIndexes = await f.db.collection("aws_connector_setups").indexes();
    await prepareTaskIntegrationSchema(f.runtime);
    await prepareTaskIntegrationSchema(f.runtime);
    await verifyFoundation(f.db);
    expect(await migrationStatus(f.db)).toEqual(registry);
    expect(await f.db.collection("aws_connector_setups").indexes()).toEqual(setupIndexes);
    expect(await snapshot()).toEqual(before);
    expect(await setup.inspect(f.actor,original.id)).toEqual(original);
  } finally { await f.close(); }
},30_000);
