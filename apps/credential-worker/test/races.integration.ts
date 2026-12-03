import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import { MongoCredentialLifecycle,MongoInfrastructure,type CredentialVerifier } from "@agentcontext/adapters-mongodb";
import { secretAdministration,secretInspection,secretResolution,secretRetirement } from "@agentcontext/adapters-secrets-manager";
import { aws,clock,lifecycle,openFixture,target,value } from "./fixture";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { credentialPermission } from "../src/permission";

it("durable candidates expire exclusively and a verifier cannot issue new work after a crossing revocation",async () => {
  const f = await openFixture(), { actor,binding } = f;
  let time = clock.now().getTime(), upstream = 0;
  const current = { now: () => new Date(time) };
  const service = new MongoCredentialLifecycle(f.runtime,current,{ next: () => randomUUID() },credentialPermission(current),new Uint8Array(32));
  const writer = secretAdministration(aws),reader = secretResolution(aws),inspector = secretInspection(aws),cleanup = secretRetirement(aws);
  try {
    const expiresAt = time+3000,command = { connectorId: binding.connectorId,operationId: "first",expectedRevision: 0,expiresAt };
    await service.submit(actor,binding,command,value(),writer,inspector);
    const verifier = { async verify(challenge: Parameters<CredentialVerifier["verify"]>[0]) {
      upstream++; return { challenge,targets: [target] };
    } };
    await service.verify(actor,binding,"first",reader,verifier);
    await service.activate(actor,binding,"first");
    time = expiresAt;
    expect(await service.inspect(actor,binding,"first")).toMatchObject({ status: "expired",active: false });
    await expect(service.active(actor,binding,{ ...target,credentialVersion: 1,purpose: "interactive" })).rejects.toThrow();
    await expect(service.activate(actor,binding,"first")).rejects.toThrow();
    await service.submit(actor,binding,{ ...command,operationId: "replace",expectedRevision: 1,expiresAt: null },value(),writer,inspector);
    await expect(service.verify(actor,binding,"replace",{ async readExact(ref,authentication) {
      const material = await reader.readExact(ref,authentication);
      await service.revoke(actor,binding,1,"revoke");
      return material;
    } },verifier)).rejects.toThrow();
    expect(upstream).toBe(1);
    await service.cleanup(actor,binding,2,cleanup);
  } finally { writer.close(); reader.close(); inspector.close(); cleanup.close(); await f.close(); }
},30000);

it("durable unknown MongoDB installation acknowledgement recovers once through a fresh client",async () => {
  const f = await openFixture(), { actor,binding } = f;
  const config = { ...testSettings(f.database),appName: "m611a-uncertain-install",retries: 0 };
  const origin = await MongoInfrastructure.open(config), writer = secretAdministration(aws),inspector = secretInspection(aws),cleanup = secretRetirement(aws);
  const input = value(), command = { operationId: "unknown-commit",connectorId: binding.connectorId,expectedRevision: 0,expiresAt: null };
  const admin = f.db.admin();
  try {
    await expect(lifecycle(origin).submit(actor,binding,command,input,writer,{ async inspect(ref) {
      const result = await inspector.inspect(ref);
      await admin.command({ configureFailPoint: "failCommand",mode: { times: 1 },data: { failCommands: ["commitTransaction"],
        appName: config.appName,writeConcernError: { code: 64,errmsg: "synthetic lost acknowledgement" },errorLabels: ["UnknownTransactionCommitResult"] } });
      return result;
    } })).rejects.toMatchObject({ code: "unknown_outcome" });
    const fresh = await MongoInfrastructure.open(testSettings(f.database));
    try {
      const recovered = lifecycle(fresh);
      expect(await recovered.submit(actor,binding,command,input,{ store: async () => { throw Error("Duplicate write"); } },inspector)).toBe("stored");
      expect(await f.db.collection("connector_credential_operations").countDocuments()).toBe(1);
      expect(await f.db.collection("connector_credential_versions").countDocuments()).toBe(1);
      expect(await recovered.metrics(actor,binding)).toMatchObject({ active: 0,pendingVerification: 1,recoveryBacklog: 0,failedOperations: 0 });
      await recovered.revoke(actor,binding,0,"revoke"); await recovered.cleanup(actor,binding,1,cleanup);
    } finally { await fresh.close(); }
  } finally {
    await admin.command({ configureFailPoint: "failCommand",mode: "off" });
    writer.close(); inspector.close(); cleanup.close(); await origin.close(); await f.close();
  }
},30000);

it("durable competing rotations on independent clients commit one replacement and preserve revocation",async () => {
  const f = await openFixture(), { actor,binding,service } = f;
  const fresh = await MongoInfrastructure.open(testSettings(f.database)), other = lifecycle(fresh);
  const writer = secretAdministration(aws),reader = secretResolution(aws),inspector = secretInspection(aws),cleanup = secretRetirement(aws);
  const verifier: CredentialVerifier = { verify: async challenge => ({ challenge,targets: [target] }) };
  try {
    for (const [id,rev] of [["original",0],["replacement-a",1],["replacement-b",1]] as const) {
      await service.submit(actor,binding,{ operationId: id,connectorId: binding.connectorId,expectedRevision: rev,expiresAt: null },value(),writer,inspector);
      await service.verify(actor,binding,id,reader,verifier);
      if (!rev) await service.activate(actor,binding,id);
    }
    await expect(service.retireOrphan(actor,binding,"replacement-a",1,cleanup)).rejects.toThrow();
    const races = await Promise.allSettled([service.activate(actor,binding,"replacement-a"),other.activate(f.second,binding,"replacement-b")]);
    expect(races.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(await f.db.collection("connector_credentials").countDocuments({ revision: 2,activeVersion: { $ne: null } })).toBe(1);
    const lost = races[0]?.status === "rejected" ? "replacement-a" : "replacement-b";
    await service.retireOrphan(actor,binding,lost,2,cleanup);
    await service.retireOrphan(actor,binding,lost,2,cleanup);
    expect((await service.inspect(actor,binding,lost)).state).toBe("retired-orphan");
    await other.revoke(f.second,binding,2,"revoke");
    await expect(service.activate(actor,binding,"original")).rejects.toThrow();
    await service.cleanup(actor,binding,3,cleanup);
  } finally { writer.close(); reader.close(); inspector.close(); cleanup.close(); await fresh.close(); await f.close(); }
},30000);
