import { fork } from "node:child_process";
import { once } from "node:events";
import { expect,it } from "vitest";
import { validateRecords,type CredentialVerifier } from "@agentcontext/adapters-mongodb";
import { secretAdministration,secretInspection,secretResolution,secretRetirement,type SecretDiagnostic } from "@agentcontext/adapters-secrets-manager";
import { SecretFailure, versionReference } from "@agentcontext/credential-management";
import { fixturePorts,testProvider,aws,clock,crashMaterial,openFixture,target,value } from "./fixture";

const verifier: CredentialVerifier = { verify: async challenge => ({ challenge,scope: "installation" as const,targets: [target] }) };
it("durable lifecycle preserves continuity, journals uncertain writes, fences competing rotation and excludes material",async () => {
  const f = await openFixture(), { actor,binding,service } = f;
  const diagnostics: SecretDiagnostic[] = [];
  const observe = (event: SecretDiagnostic) => { diagnostics.push(event); };
  const { writer,inspector,reader,cleanup: retirement } = testProvider === "mongodb" ? await fixturePorts(f.runtime) : {
    writer: secretAdministration(aws,observe),inspector: secretInspection(aws,observe),
    reader: secretResolution(aws,observe),cleanup: secretRetirement(aws,observe) };
  const initial = value(), replacement = value();
  const command = (operationId: string,expectedRevision: number) => ({ operationId,expectedRevision,expiresAt: null,connectorId: binding.connectorId });
  const active = (credentialVersion: number) => service.active(actor,binding,{ ...target,credentialVersion,purpose: "interactive" });
  let writes = 0;
  const counted = { store: async (...args: Parameters<typeof writer.store>) => { writes++; await writer.store(...args); } };
  try {
    const admitted = command("create",0);
    const call = service.submit(actor,binding,admitted,initial,{ store: async (...args) => {
      await counted.store(...args); throw new SecretFailure("unknown-outcome");
    } },inspector);
    admitted.operationId = "changed";
    await expect(call).rejects.toThrow("unknown-outcome");
    expect((await service.inspect(actor,binding,"create")).state).toBe("unknown");
    await expect(active(1)).rejects.toThrow();
    await expect(service.submit(actor,binding,command("create",0),value(),counted,inspector)).rejects.toThrow();
    expect(await service.submit(actor,binding,command("create",0),initial,counted,inspector)).toBe("stored");
    expect(writes).toBe(1);
    await expect(service.activate(actor,binding,"create")).rejects.toThrow();
    await service.verify(actor,binding,"create",reader,verifier); await service.activate(actor,binding,"create");
    expect((await active(1)).reference).toEqual(versionReference(binding,"create",testProvider));
    await service.submit(actor,binding,command("rotate",1),replacement,counted,inspector);
    await service.submit(actor,binding,command("stale",1),value(),counted,inspector);
    await service.verify(actor,binding,"rotate",reader,verifier); await service.verify(actor,binding,"stale",reader,verifier);
    expect(JSON.stringify(await reader.readExact((await active(1)).reference,binding.authentication)) === JSON.stringify(initial)).toBe(true);
    await service.activate(actor,binding,"rotate");
    await expect(service.activate(actor,binding,"stale")).rejects.toThrow();
    await expect(active(1)).rejects.toThrow();
    expect(JSON.stringify(await reader.readExact((await active(2)).reference,binding.authentication)) === JSON.stringify(replacement)).toBe(true);
    await f.db.collection("connector_shares").updateOne({ id: "share" },{ $set: { status: "revoked" } });
    await expect(active(2)).rejects.toThrow();
    await f.db.collection("connector_shares").updateOne({ id: "share" },{ $set: { status: "active" } });
    await service.revoke(actor,binding,2,"revoke");
    await expect(active(2)).rejects.toThrow();
    await expect(service.activate(actor,binding,"rotate")).rejects.toThrow();
    await service.cleanup(actor,binding,3,retirement);
    expect((await service.inspect(actor,binding,"create")).cleanup).toBe("scheduled");
    await validateRecords(f.db);
    let forbidden = 0;
    for (const { name } of await f.db.listCollections().toArray()) {
      for await (const doc of f.db.collection(name).find({})) if (JSON.stringify(doc).includes("synthetic-canary-")) forbidden++;
    }
    const counts = { credentials: await f.db.collection("connector_credentials").countDocuments(),
      versions: await f.db.collection("connector_credential_versions").countDocuments(),
      activePointers: await f.db.collection("connector_credentials").countDocuments({ activeVersion: { $ne: null } }),
      operations: await f.db.collection("connector_credential_operations").countDocuments(),audit: await f.db.collection("audit_events").countDocuments(),
      writes,forbidden };
    expect(counts).toEqual({ credentials: 1,versions: 3,activePointers: 0,operations: 3,audit: 15,writes: 3,forbidden: 0 });
    expect(JSON.stringify(diagnostics).includes("synthetic-canary-")).toBe(false);
    const providerCalls: Record<string,number> = {};
    for (const event of diagnostics) providerCalls[event.operation] = (providerCalls[event.operation] ?? 0)+1;
    if (testProvider === "mongodb") expect(await f.db.collection("secret_material").countDocuments({ removed: true })).toBe(3);
    else {
      expect(providerCalls.CreateSecret).toBe(1);
      expect(providerCalls.PutSecretValue).toBe(2);
      expect(providerCalls.DeleteSecret).toBe(1);
    }
    console.log("Credential evidence",JSON.stringify({ ...counts,providerCalls }));
  } finally { writer.close(); inspector.close(); reader.close(); retirement.close(); await f.close(); }
},30000);
it.each(["before-storage","after-storage","before-install","after-commit"])("durable independent-process recovery at %s preserves attribution after session revocation",async cut => {
  const f = await openFixture(), { inspector,cleanup: retirement,writer } = await fixturePorts(f.runtime);
  const child = fork(new URL("./storage-child.ts",import.meta.url),[f.database,cut],{ execArgv: ["--import","tsx"],stdio: ["ignore","ignore","inherit","ipc"] });
  const exit = once(child,"exit");
  try {
    expect(await Promise.race([once(child,"message").then(([m]) => m),exit.then(() => "premature-exit")])).toBe(cut);
    child.kill(); await exit;
    expect(await f.db.collection("connector_credential_versions").countDocuments()).toBe(cut === "after-commit" ? 1 : 0);
    await f.db.collection("iam_sessions").updateOne({ id: f.actor.sessionId },{ $set: { revokedAt: clock.now().toISOString() } });
    await expect(f.service.reconcile(f.actor,f.binding,"crash",inspector)).rejects.toThrow();
    const state = await f.service.reconcile(f.second,f.binding,"crash",inspector);
    if (cut === "before-storage") {
      expect(state).toBe("unknown");
      await f.service.submit(f.second,f.binding,{ operationId: "crash",connectorId: f.binding.connectorId,expectedRevision: 0,expiresAt: null },
        crashMaterial(f.database),writer,inspector);
    } else expect(state).toBe("stored");
    expect(await f.service.inspect(f.second,f.binding,"crash")).toMatchObject({ active: false,originalActor: "manager",recoveryActor: cut === "after-commit" ? "manager" : "replacement" });
    await expect(f.service.activate(f.second,f.binding,"crash")).rejects.toThrow();
    await f.service.revoke(f.second,f.binding,0,"revoke-pending"); await f.service.cleanup(f.second,f.binding,1,retirement);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); writer.close(); inspector.close(); retirement.close(); await f.close(); }
},30000);
