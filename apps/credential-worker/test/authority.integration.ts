import { randomBytes } from "node:crypto";
import { expect,it } from "vitest";
import { secretAdministration,secretInspection,secretResolution,secretRetirement } from "@agentcontext/adapters-secrets-manager";
import { ActionBoundary, type CredentialBinding } from "@agentcontext/credential-management";
import { aws,clock,openFixture,target,value } from "./fixture";

it("durable independent personal credentials require exact delegation and an eligible owner at final issue",async () => {
  const f = await openFixture(), { actor,second,service } = f;
  const writer = secretAdministration(aws), inspector = secretInspection(aws),retirement = secretRetirement(aws);
  const reader = secretResolution(aws);
  const binding: CredentialBinding = { ...f.binding,workspaceId: actor.workspaceId,ownerId: actor.principalId,authentication: "github-fine-grained-token" };
  const expiresAt = clock.now().getTime()+3600000;
  const cmd = { operationId: "personal",expectedRevision: 0,connectorId: binding.connectorId,expiresAt };
  const use = { ...target,purpose: "interactive" as const,credentialVersion: 1 };
  const token = { authentication: "github-fine-grained-token" as const,token: randomBytes(24).toString("hex") };
  try {
    await f.db.collection("workspace_modes").updateOne({ workspaceId: actor.workspaceId },{ $set: { mode: "independent" } });
    await f.db.collection("connector_activations").updateOne({ id: binding.connectorId },{ $set: { mode: "independent" } });
    await f.db.collection("iam_organisations").updateOne({ id: actor.organisationId },{ $set: { "connectorPolicy.allowIndependentConnectors": false } });
    await expect(service.submit(actor,binding,cmd,token,writer,inspector)).rejects.toThrow();
    await f.db.collection("iam_organisations").updateOne({ id: actor.organisationId },{ $set: { "connectorPolicy.allowIndependentConnectors": true } });
    await expect(service.submit(second,binding,cmd,token,writer,inspector)).rejects.toThrow();
    await service.submit(actor,binding,cmd,token,writer,inspector);
    await service.verify(actor,binding,"personal",reader,{ verify: async challenge => ({ challenge,targets: [target] }) });
    await service.activate(actor,binding,"personal");
    await expect(service.active(second,binding,use)).rejects.toThrow();
    const grant = await service.delegate(actor,binding,{ expectedRevision: 2,expectedCredentialVersion: 1,principalId: second.principalId,
      authorisation: { kind: "delegation",purposes: ["interactive"] },expiresAt,target });
    await expect(service.active(second,binding,use)).resolves.toMatchObject({ revision: 1 });
    await expect(service.active(second,binding,{ ...use,purpose: "background" })).rejects.toThrow();
    await expect(service.active(second,binding,{ ...use,providerResourceId: "other" })).rejects.toThrow();
    await expect(service.active({ ...second,organisationId: "foreign" },binding,use)).rejects.toThrow();
    await f.db.collection("iam_memberships").updateOne({ userId: actor.principalId },{ $set: { status: "removed" } });
    await expect(service.active(second,binding,use)).rejects.toThrow();
    await f.db.collection("iam_memberships").updateOne({ userId: actor.principalId },{ $set: { status: "active" } });
    await service.revokeDelegation(actor,binding,grant);
    await expect(service.active(second,binding,use)).rejects.toThrow();
    const invocationId = "b".repeat(64);
    let dispatched = false;
    const boundary = new ActionBoundary({ current: () => service.active(actor,binding,use) },{
      async readExact() { await service.revoke(actor,binding,1,"crossing-read"); return token; }
    },{ async dispatch() { dispatched = true; } },clock);
    await expect(boundary.execute({ ...actor,credentialRevision: 1,receipt: { invocationId,ordinal: 1,attemptId: invocationId+":a1",
      fence: { executionId: "execution",workerId: "worker",leaseId: "lease",simulationGeneration: 1,fencingToken: 1 } } })).rejects.toThrow();
    expect(dispatched).toBe(false);
    await service.cleanup(actor,binding,2,retirement);
  } finally { reader.close(); writer.close(); inspector.close(); retirement.close(); await f.close(); }
},30000);

it("durable recovery classifies orphaned material after rollback and a revocation races pending storage",async () => {
  const f = await openFixture(), { actor,binding,service } = f;
  const writer = secretAdministration(aws), inspector = secretInspection(aws),retirement = secretRetirement(aws);
  const command = { operationId: "initial",expectedRevision: 0,connectorId: binding.connectorId,expiresAt: null };
  try {
    await expect(service.submit(actor,binding,command,value(),{ async store(...args) {
      await writer.store(...args);
      await service.revoke(actor,binding,0,"revoked-during-write");
      // Abort installation at its first immutable insert. The external object already exists.
      await f.db.command({ collMod: "connector_credential_versions",validator: { schemaVersion: { $eq: 99 } } });
    } },inspector)).rejects.toThrow();
    expect(await f.db.collection("connector_credential_versions").countDocuments()).toBe(0);
    await f.db.command({ collMod: "connector_credential_versions",validator: {} });
    expect(await service.reconcile(actor,binding,"initial",inspector)).toBe("orphan");
    await expect(service.activate(actor,binding,"initial")).rejects.toThrow();
    await service.cleanup(actor,binding,1,retirement);
  } finally { writer.close(); inspector.close(); retirement.close(); await f.close(); }
},30000);
