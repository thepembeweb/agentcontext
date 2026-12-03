import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import { MongoExecutionStore,MongoExecutionTools,MongoGraphState } from "@agentcontext/adapters-mongodb";
import { secretAdministration,secretInspection,secretResolution,secretRetirement } from "@agentcontext/adapters-secrets-manager";
import { ActionBoundary } from "@agentcontext/credential-management";
import { canonicalJson,jiraCreate,sha256 } from "@agentcontext/domain";
import { toolOperationKey } from "@agentcontext/domain/execution";
import { executionFixture } from "../../../packages/adapters-mongodb/test/execution-conformance";
import { aws,clock,openFixture,target,value } from "./fixture";

it("durable action requires the actual M6.4 attempt, tool, arguments, approval and single-use dispatch fence",async () => {
  const f = await openFixture(), { actor,binding,service } = f;
  const writer = secretAdministration(aws),reader = secretResolution(aws),inspector = secretInspection(aws),cleanup = secretRetirement(aws);
  try {
    const canary = value();
    await service.submit(actor,binding,{ operationId: "store",connectorId: binding.connectorId,expectedRevision: 0,expiresAt: null },canary,writer,inspector);
    await service.verify(actor,binding,"store",reader,{ verify: async challenge => ({ challenge,targets: [target] }) });
    await service.activate(actor,binding,"store");
    const now = clock.now().getTime(), timestamp = clock.now().toISOString();
    const base = executionFixture(), tool = { id: "synthetic-read",version: 1 }, args = { repository: "sample" };
    const tenant = { organisationId: actor.organisationId,workspaceId: actor.workspaceId };
    const connectorId = binding.connectorId, resource = { id: target.providerResourceId };
    const snapshot = { ...base.compositionSnapshot,...tenant,tools: [{ tool,connectorId }],
      connectorBindings: [{ connectorId,mode: "managed" as const,resourceIds: [resource.id],requiredCapabilities: ["read"] }] };
    const execution = { ...base,...tenant,principalId: actor.principalId,compositionSnapshot: snapshot };
    const store = new MongoExecutionStore(f.runtime,actor,1,{ check: async () => ({ role: "owner",revision: 1,validUntil: now+60000 }) },clock,{ next: () => randomUUID() });
    await f.db.collection("exec_definitions").insertOne({ ...tenant,schemaVersion: 1,kind: "tool",value: { ...tool,createdBy: actor.principalId,
      createdAt: timestamp,name: "Synthetic read",description: "",status: "active",inputSchema: jiraCreate.inputSchema,
      outputSchema: jiraCreate.outputSchema,capabilities: ["external-read"],sideEffect: "read-only",timeoutMs: 1000,maxAttempts: 1 } });
    expect(await store.create(execution,"synthetic-start",{ question: "Read the selected repository" })).toBe("created");
    const lease = await store.acquireLease(execution.id,"worker",100);
    if (lease.status !== "acquired") throw Error("Missing lease");
    await store.transition(lease.lease,1,"running",null);
    const graph = snapshot.graph, call = { id: "proposal",modelCallId: "turn-1",tool,arguments: args };
    const graphStore = new MongoGraphState(store,lease.lease);
    await graphStore.persistCheckpoint({ id: "parent",parentId: null,namespace: "",graph,formatVersion: 1,pendingWrites: [],
      state: { format: 1,checkpoint: { v: 4,id: "parent",ts: timestamp,channel_versions: {},versions_seen: {},channel_values: {
        data: { format: 1,graph: { ...graph },executionId: execution.id,steps: 2,turn: 1,messages: [],outcome: { kind: "tool-calls",calls: [call] },edge: null,finished: false }
      } },metadata: { source: "loop",step: 2,parents: {} },newVersions: {} } });
    let approvalRequired = false;
    const gateway = new MongoExecutionTools(store,lease.lease,async () => ({ validUntil: now+1000,approvalRequired }));
    const occurrence = { namespace: "",nodeId: "tools",occurrence: "turn-1",ordinal: 0 };
    const invocationId = await sha256(JSON.stringify(["agentcontext-invocation-v1",tenant.organisationId,tenant.workspaceId,execution.id,1,
      graph.id,graph.version,"","tools","turn-1",0]));
    const argumentsHash = await sha256(canonicalJson(args));
    await gateway.ensureIntent({ tool,connectorId,resource,invocationId,idempotencyKey: await toolOperationKey(invocationId,tool,connectorId,resource,argumentsHash),
      argumentsHash,occurrence,effect: "read-only",argumentHashAlgorithm: "sha256-json-v1",checkpointId: "parent",maxAttempts: 1 });
    const claimed = await gateway.claim(invocationId,1);
    if (claimed.status !== "admitted") throw Error("Missing attempt");
    const identity = { ...actor,receipt: claimed.receipt,credentialRevision: 1 };
    let dispatches = 0;
    const provider = { async dispatch(_identity: unknown,material: unknown) {
      expect(JSON.stringify(material) === JSON.stringify(canary)).toBe(true);
      dispatches++;
    } };
    const authority = gateway.credentialAction(service,tool,"read",args);
    const changing = new ActionBoundary(authority,{ async readExact(...params) {
      const material = await reader.readExact(...params); approvalRequired = true; return material;
    } },provider,clock);
    await expect(changing.execute(identity)).rejects.toThrow(); expect(dispatches).toBe(0);
    approvalRequired = false;
    const action = new ActionBoundary(authority,reader,provider,clock);
    await expect(action.execute({ ...identity,receipt: { ...claimed.receipt,fence: { ...claimed.receipt.fence,fencingToken: 44 } } })).rejects.toThrow();
    await action.execute(identity);
    await expect(action.execute(identity)).rejects.toThrow();
    expect(dispatches).toBe(1);
    expect(await f.db.collection("exec_invocations").countDocuments({ credentialPin: { $type: "string" } })).toBe(1);
    expect(await f.db.collection("exec_attempts").countDocuments({ issuedAt: { $ne: null } })).toBe(1);
    for (const table of ["exec_records","exec_checkpoints","exec_invocations","exec_attempts","exec_traces","exec_content","exec_outbox","audit_events"]) {
      const rows = await f.db.collection(table).find({}).toArray();
      expect(rows.length,table).toBeGreaterThan(0);
      expect(JSON.stringify(rows).includes(canary.privateKey),table).toBe(false);
    }
    await service.revoke(actor,binding,1,"cleanup"); await service.cleanup(actor,binding,2,cleanup);
  } finally { writer.close(); reader.close(); inspector.close(); cleanup.close(); await f.close(); }
},30000);
