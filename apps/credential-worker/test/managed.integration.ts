import { fork } from "node:child_process";
import { once } from "node:events";
import { ActionBoundary,SecretFailure } from "@agentcontext/credential-management";
import type { ConnectorTarget } from "@agentcontext/domain";
import { expect,it } from "vitest";
import { secretAdministration,secretInspection,secretResolution,secretRetirement } from "@agentcontext/adapters-secrets-manager";
import { PersistenceError,type Attribution } from "@agentcontext/adapters-mongodb";
import { aws,clock,openFixture,target,value } from "./fixture";

async function separate(database: string,workspaceId: string,command: string,id: string,revision: number) {
  const child = fork(new URL("./managed-child.ts",import.meta.url),[database,workspaceId,command,id,String(revision)],{
    execArgv: ["--import","tsx"],stdio: ["ignore","ignore","inherit","ipc"] });
  const stopped = once(child,"exit");
  if (command === "interrupt-storage") {
    try {
      const [state] = await Promise.race([once(child,"message"),stopped]);
      expect(state).toBe("provider-stored");
    } finally { child.kill(); await stopped; }
  } else {
    const [code] = await stopped;
    if (code === 23) throw new PersistenceError("conflict");
    expect(code).toBe(0);
  }
}

async function share(f: Awaited<ReturnType<typeof openFixture>>,workspaceId: string,resource: string) {
  const a = { ...f.actor,workspaceId };
  for (const table of ["iam_workspaces","workspace_modes","iam_memberships","connector_activations","connector_shares"]) {
    const query = table === "iam_workspaces" ? { id: f.actor.workspaceId } : { workspaceId: f.actor.workspaceId };
    for (const original of await f.db.collection(table).find(query,{ projection: { _id: 0 } }).toArray()) {
      if (table === "iam_workspaces") Object.assign(original,{ id: workspaceId,name: workspaceId,nameKey: workspaceId });
      else original.workspaceId = workspaceId;
      if (table === "connector_activations") original.resources[0].member.providerResourceId = resource;
      await f.db.collection(table).insertOne(original);
    }
  }
  return a;
}

it("serves disjoint managed shares with one verified installation version and preserves both during rotation",async () => {
  const f = await openFixture(), { actor,binding,service } = f;
  let reads = 0,providerEntries = 0;
  const writer = secretAdministration(aws),reader = secretResolution(aws,e => { if (e.operation === "GetSecretValue") reads++; }),inspector = secretInspection(aws),cleanup = secretRetirement(aws);
  const other = { ...target,providerResourceId: "second-repository" };
  const use = (who: Attribution,id: string,revision: number) => service.active(who,binding,{
    ...target,providerResourceId: id,purpose: "interactive",credentialVersion: revision });
  try {
    const b = await share(f,"workspace-b",other.providerResourceId);
    const store = (who: Attribution,id: string,revision: number) => service.submit(who,binding,{
      expectedRevision: revision,connectorId: binding.connectorId,expiresAt: null,operationId: id },value(),writer,inspector);
    const verify = (who: Attribution,id: string,targets: ConnectorTarget[]) => service.verify(who,binding,id,reader,{
      verify: async challenge => ({ challenge,scope: "installation" as const,targets }) });
    await store(actor,"initial",0);
    await verify(actor,"initial",[target,other]);
    await service.activate(actor,binding,"initial");
    const initial = (await use(actor,target.providerResourceId,1)).reference;
    expect((await use(b,other.providerResourceId,1)).reference).toEqual(initial);
    await expect(use(b,target.providerResourceId,1)).rejects.toThrow();
    await expect(use(actor,other.providerResourceId,1)).rejects.toThrow();
    const attemptId = "a".repeat(64);
    const invoke = (who: Attribution,resource: string) => new ActionBoundary({ current: () => use(who,resource,1) },reader,{
      async dispatch(_identity,material) { expect(material.authentication).toBe("github-installation"); providerEntries++; }
    },clock).execute({ ...who,credentialRevision: 1,receipt: { invocationId: attemptId,ordinal: 1,attemptId: attemptId+":a1",
      fence: { executionId: "fixture",workerId: "worker",leaseId: "lease",simulationGeneration: 1,fencingToken: 1 } } });
    const before = reads;
    await invoke(actor,target.providerResourceId); await invoke(b,other.providerResourceId);
    await expect(invoke(actor,other.providerResourceId)).rejects.toThrow();
    await expect(invoke(b,target.providerResourceId)).rejects.toThrow();
    expect({ reads: reads-before,providerEntries }).toEqual({ reads: 2,providerEntries: 2 });
    const c = await share(f,"workspace-c",other.providerResourceId);
    await use(c,other.providerResourceId,1);
    await f.db.collection("connector_activations").updateOne({ workspaceId: c.workspaceId },{ $set: { "resources.0.member.providerResourceId": "unverified" } });
    await expect(use(c,"unverified",1)).rejects.toThrow();
    await f.db.collection("workspace_modes").updateOne({ workspaceId: c.workspaceId },{ $set: { mode: "independent" } });
    await expect(use(c,other.providerResourceId,1)).rejects.toThrow();
    for (const changed of [{ region: "us-east-1" },{ capability: "write" },{ providerResourceId: "Sample" }]) {
      await expect(service.active(actor,binding,{ ...target,...changed,purpose: "interactive",credentialVersion: 1 })).rejects.toThrow();
    }
    await expect(service.active(actor,{ ...binding,originId: "different" },{ ...target,purpose: "interactive",credentialVersion: 1 })).rejects.toThrow();
    await store(actor,"partial",1);
    await f.db.collection("iam_accounts").updateOne({ id: f.second.principalId },{ $set: { organisationRole: "organisation-member" } });
    await expect(verify(f.second,"partial",[target,other])).rejects.toThrow();
    await expect(service.verify(actor,binding,"partial",reader,{ verify: async () => { throw Error("Synthetic upstream refusal"); } })).rejects.toThrow();
    expect((await use(actor,target.providerResourceId,1)).reference).toEqual(initial);
    await verify(actor,"partial",[target]);
    await expect(service.activate(actor,binding,"partial")).rejects.toThrow();
    expect((await use(b,other.providerResourceId,1)).reference).toEqual(initial);
    for (const [index,manager] of [b,actor].entries()) {
      const id = "rotate-"+index,rev = index+1;
      await store(manager,id,rev);
      await verify(manager,id,[target,other]);
      await service.activate(manager,binding,id);
      expect((await use(b,other.providerResourceId,rev+1)).reference).toEqual((await use(actor,target.providerResourceId,rev+1)).reference);
      await expect(use(actor,target.providerResourceId,rev)).rejects.toThrow();
    }
    await f.db.collection("connector_shares").updateOne({ workspaceId: actor.workspaceId },{ $set: { status: "revoked" } });
    await expect(use(actor,target.providerResourceId,3)).rejects.toThrow();
    await use(b,other.providerResourceId,3);
    await service.revoke(b,binding,3,"revoke");
    await expect(use(b,other.providerResourceId,3)).rejects.toThrow();
    await service.cleanup(b,binding,4,cleanup);
    const counts = { organisations: await f.db.collection("iam_organisations").countDocuments(),
      workspaces: await f.db.collection("iam_workspaces").countDocuments(),shares: await f.db.collection("connector_shares").countDocuments(),
      credentials: await f.db.collection("connector_credentials").countDocuments(),versions: await f.db.collection("connector_credential_versions").countDocuments(),
      coverage: await f.db.collection("connector_credential_operations").countDocuments({ "verifiedProjection.scope": "installation" }),
      active: await f.db.collection("connector_credentials").countDocuments({ activeVersion: { $ne: null } }),
      rotations: await f.db.collection("audit_events").countDocuments({ action: "credential:rotated" }),
      revocations: await f.db.collection("audit_events").countDocuments({ action: "credential:revoked" }) };
    expect(counts).toEqual({ organisations: 1,workspaces: 3,shares: 3,credentials: 1,versions: 4,coverage: 4,active: 0,rotations: 2,revocations: 1 });
    const dependencies = await f.db.collection("workspace_modes").find({},{ projection: { _id: 0,workspaceId: 1,dependencyRevision: 1 } }).toArray();
    let plaintext = 0;
    for (const { name } of await f.db.listCollections({},{ nameOnly: true }).toArray()) {
      for await (const record of f.db.collection(name).find({})) if (JSON.stringify(record).includes("synthetic-canary-")) plaintext++;
    }
    expect(plaintext).toBe(0);
    console.log("Managed rotation evidence",counts,dependencies,{ reads,providerEntries,plaintext,audit: await f.db.collection("audit_events").countDocuments() });
  } finally { writer.close(); reader.close(); inspector.close(); cleanup.close(); await f.close(); }
},30000);

it.each(["rotation","revocation","share"] as const)("fences a managed read crossing %s in another durable transaction",async change => {
  const f = await openFixture(),{ actor,binding,service } = f;
  const writer = secretAdministration(aws),reader = secretResolution(aws),inspector = secretInspection(aws),cleanup = secretRetirement(aws);
  const bTarget = { ...target,providerResourceId: "b" },use = { ...target,purpose: "interactive" as const,credentialVersion: 1 };
  try {
    const b = await share(f,"workspace-b","b");
    const verify = (who: Attribution,id: string) => service.verify(who,binding,id,reader,{ verify: async challenge =>
      ({ challenge,scope: "installation",targets: [target,bTarget] }) });
    await service.submit(actor,binding,{ connectorId: binding.connectorId,expectedRevision: 0,operationId: "initial",expiresAt: null },value(),writer,inspector);
    await verify(actor,"initial"); await service.activate(actor,binding,"initial");
    if (change === "rotation") {
      await separate(f.database,b.workspaceId,"interrupt-storage","replacement",1);
      expect((await service.active(actor,binding,use)).revision).toBe(1);
      await separate(f.database,b.workspaceId,"recover","replacement",1);
      expect((await service.inspect(b,binding,"replacement")).state).toBe("stored");
      await verify(b,"replacement");
    }
    const id = "c".repeat(64);
    let calls = 0;
    const boundary = new ActionBoundary({ current: () => service.active(actor,binding,use) },{
      async readExact(...args) {
        const material = await reader.readExact(...args);
        if (change === "share") await f.db.collection("connector_shares").updateOne({ workspaceId: actor.workspaceId },{ $set: { status: "revoked" } });
        else await separate(f.database,b.workspaceId,change === "rotation" ? "activate" : "revoke","replacement",1);
        return material;
      }
    },{ async dispatch() { calls++; } },clock);
    await expect(boundary.execute({ ...actor,credentialRevision: 1,receipt: { invocationId: id,ordinal: 1,attemptId: id+":a1",
      fence: { executionId: "fixture",workerId: "worker",leaseId: "lease",simulationGeneration: 1,fencingToken: 1 } } })).rejects.toThrow();
    expect(calls).toBe(0);
    if (change === "revocation") await expect(service.active(b,binding,{ ...use,...bTarget })).rejects.toThrow();
    else {
      const revision = change === "rotation" ? 2 : 1;
      expect((await service.active(b,binding,{ ...use,...bTarget,credentialVersion: revision })).revision).toBe(revision);
      await service.revoke(b,binding,revision,"final");
    }
    await service.cleanup(b,binding,change === "rotation" ? 3 : 2,cleanup);
  } finally { writer.close(); reader.close(); inspector.close(); cleanup.close(); await f.close(); }
},30000);

it("keeps active coverage across failed storage, stale verification and competing cross-workspace activation",async () => {
  const f = await openFixture(),{ actor,binding,service } = f;
  const writer = secretAdministration(aws),reader = secretResolution(aws),inspector = secretInspection(aws),cleanup = secretRetirement(aws);
  const all = [target,{ ...target,providerResourceId: "b" }];
  try {
    const b = await share(f,"workspace-b","b");
    const command = (id: string,revision: number) => ({ connectorId: binding.connectorId,expectedRevision: revision,operationId: id,expiresAt: null });
    const candidate = async (who: Attribution,id: string,revision: number) => {
      await service.submit(who,binding,command(id,revision),value(),writer,inspector);
      await service.verify(who,binding,id,reader,{ verify: async challenge => ({ challenge,scope: "installation",targets: all }) });
    };
    await candidate(actor,"initial",0); await service.activate(actor,binding,"initial");
    await expect(service.submit(b,binding,command("failure",1),value(),{ async store() { throw new SecretFailure("access-denied"); } },inspector)).rejects.toThrow();
    await service.submit(b,binding,command("stale",1),value(),writer,inspector);
    await expect(service.verify(b,binding,"stale",reader,{ async verify(challenge) {
      await f.db.collection("workspace_modes").updateOne({ workspaceId: b.workspaceId },{ $inc: { dependencyRevision: 1 } });
      return { challenge,scope: "installation",targets: all };
    } })).rejects.toThrow();
    await expect(service.activate(b,binding,"stale")).rejects.toThrow();
    await candidate(actor,"a",1); await candidate(b,"b",1);
    const results = await Promise.allSettled([separate(f.database,actor.workspaceId,"activate","a",1),service.activate(b,binding,"b")]);
    expect(results.filter(x => x.status === "fulfilled")).toHaveLength(1);
    expect(results.find(x => x.status === "rejected")).toMatchObject({ reason: { code: "conflict" } });
    for (const [i,who] of [actor,b].entries()) expect((await service.active(who,binding,{ ...all[i]!,purpose: "interactive",credentialVersion: 2 })).revision).toBe(2);
    expect(await f.db.collection("audit_events").countDocuments({ action: "credential:rotated" })).toBe(1);
    await service.revoke(b,binding,2,"final"); await service.cleanup(b,binding,3,cleanup);
  } finally { writer.close(); reader.close(); inspector.close(); cleanup.close(); await f.close(); }
},30000);
