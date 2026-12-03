import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import { MongoCredentialLifecycle } from "@agentcontext/adapters-mongodb";
import { secretAdministration,secretInspection,secretResolution,secretRetirement } from "@agentcontext/adapters-secrets-manager";
import { aws,clock,openFixture,target,value } from "./fixture";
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
    const verifier = { async verify(challenge: Parameters<import("@agentcontext/adapters-mongodb").CredentialVerifier["verify"]>[0]) {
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
