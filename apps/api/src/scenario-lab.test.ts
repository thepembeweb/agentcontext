import { expect,it,vi } from "vitest";
import { createDemoRuntime, demoOrganisationId, demoScenarios, VirtualClock } from "@agentcontext/demo-runtime";
import { checkoutConnectorId } from "@agentcontext/demo-runtime/agent-composition";
import { SyntheticLambdaData } from "@agentcontext/adapters-mock/execution";
import { ScriptedModelAdapter } from "@agentcontext/adapters-mock";
import type { ModelScheduler } from "@agentcontext/ports";
import { LabCommand, type LabChange } from "@agentcontext/contracts";
import { simulatedGraphHandler } from "./simulated-graph";
import { latch, workspace } from "./graph-test-fixture";

const owner = {organisationId:demoOrganisationId,principalId:"user-olivia",requestId:"lab-test"};
const allowed = () => true;
async function fixture(provider = new SyntheticLambdaData(), timing?: {durationMs?:number; barrier?:(stage:string)=>Promise<void>}) {
  const clock = new VirtualClock(new Date("2026-01-15T09:00:00Z"));
  const timers = new Map<() => void, number>();
  const scheduler: ModelScheduler = {schedule(ms, callback) {
    timers.set(callback, clock.now().getTime() + ms);
    return () => { timers.delete(callback); };
  }};
  const hasher = {hash:async(value:string)=>value,verify:async(value:string,hash:string)=>value===hash};
  const runtime = await createDemoRuntime({clock,hasher,tokens:{...hasher,issue:async()=>{const token=crypto.randomUUID();return {token,tokenHash:token};}},
    ...(timing && {executionScheduler:scheduler}),
    ...(timing?.durationMs && {executionCeilings:{maxSteps:12,maxToolInvocations:8,maxDurationMs:timing.durationMs,
      maxRetries:1,maxTotalTokens:4000,maxCostUsdMicros:10000}}),
    syntheticLambdaData:provider, executionHandlerFactory:(catalog,tools,approvals,time,consume,scheduling)=>
      simulatedGraphHandler(time,catalog,tools,scheduling,approvals,timing?.barrier,consume)});
  const pin = () => ({expectedGeneration:runtime.state.simulationGeneration,expectedRevision:runtime.controlRevision()});
  const change = (command:LabChange) => runtime.manage(owner,allowed,command);
  function fireDue() {
    for (const [callback, at] of timers) if (at <= clock.now().getTime()) { timers.delete(callback); callback(); }
  }
  return {runtime,pin,change,clock,fireDue};
}

const investigator = {agentProfileId:"agent-lambda-investigator", investigation:{question:"What is the configuration of checkout?"}};
const daniel = {...owner, principalId:"user-daniel"};

it.each(["tool timeout", "operational advance", "authority withdrawal"] as const)(
  "preserves the issued configuration receipt during %s", async scenario => {
    const provider = new SyntheticLambdaData(), entered = latch(), release = latch(), retained = latch();
    const configuration = provider.configuration.bind(provider);
    const calls = vi.spyOn(provider,"configuration").mockImplementationOnce(async ctx => {
      const response = await configuration(ctx);
      entered.open(); await release.wait; return response;
    });
    const {runtime,pin,change,clock,fireDue} = await fixture(provider,{});
    await runtime.load("connector-outage");
    const state = runtime.state, repo = state.executionRepository;
    const execute = vi.spyOn(state.executionHandler,"execute"), model = vi.spyOn(ScriptedModelAdapter.prototype,"invoke");
    const observe = repo.toolInvocations.retainLateEvidence.bind(repo.toolInvocations);
    vi.spyOn(repo.toolInvocations,"retainLateEvidence").mockImplementation(async (...args) => {
      const result = await observe(...args);
      if (args[2].effect === "completed") retained.open();
      return result;
    });
    try {
      const record = await state.executionService.create(daniel,workspace,investigator);
      const scope = {...record,executionId:record.id};
      const work = state.executionWorker.processNext();
      await entered.wait;
      const lease = execute.mock.calls[0]![0].lease, ctx = calls.mock.calls[0]![0];
      const ledger = () => repo.toolInvocations.listInvocations(scope);
      expect((await ledger()).at(-1)).toMatchObject({tool:{id:"lambda-config"},status:"running",attempts:[{attemptId:ctx.attemptId}]});
      if (scenario === "tool timeout") {
        expect(ctx.timeoutMs).toBe(5000);
        clock.advance(ctx.timeoutMs); fireDue();
        await work;
        expect(ctx.signal.aborted).toBe(true);
        expect(runtime.inspect().now).toBe(record.createdAt);
        expect(await repo.findById(record.id)).toMatchObject({status:"failed",terminalOutcome:{code:"TOOL_TIMEOUT"}});
        const row = (await ledger())[1]!;
        expect(row).toMatchObject({status:"outcome-unknown",attempts:[{evidence:{effect:"unknown",code:"timeout"}}]});
        release.open(); await retained.wait;
        expect(await repo.toolInvocations.findLateEvidence(scope,row.invocationId,ctx.attemptId)).toEqual({effect:"completed"});
        expect(repo.protectedResult(record,allowed)).toBeNull();
        expect(model).toHaveBeenCalledTimes(2);
      } else {
        if (scenario === "authority withdrawal") await state.resourceGrants.add(daniel,workspace,{
          resourceType:"tool",resourceId:"lambda-config",subjectType:"user",subjectId:daniel.principalId,
          effect:"deny",actions:["tool:execute"],expiresAt:null
        });
        await change({...pin(),operation:"advance",milliseconds:3600000});
        expect(await repo.isLeaseCurrent(lease)).toBe(true);
        expect(repo.remainingDuration(record)).toBe(record.effectiveLimits.maxDurationMs);
        release.open(); await work;
        if (scenario === "operational advance") {
          expect(await repo.findById(record.id)).toMatchObject({status:"succeeded",workerAttempts:1});
          expect(repo.protectedResult(record,allowed)).toBeTruthy();
          expect((await ledger())[1]).toMatchObject({status:"succeeded",attempts:[{attemptId:ctx.attemptId,evidence:{effect:"completed"}}]});
          expect(model).toHaveBeenCalledTimes(3);
        } else {
          expect(await repo.findById(record.id)).toMatchObject({status:"failed"});
          expect(repo.protectedResult(record,allowed)).toBeNull();
          const row = (await ledger())[1]!;
          expect(row).toMatchObject({status:"outcome-unknown",attempts:[{attemptId:ctx.attemptId,evidence:{effect:"unknown"}}]});
          expect(await repo.toolInvocations.findLateEvidence(scope,row.invocationId,ctx.attemptId))
            .toEqual({effect:"completed-failure",code:"rejected"});
        }
      }
      expect(await repo.isLeaseCurrent(lease)).toBe(false);
      expect((await repo.listCheckpoints(scope,"")).every(cp => cp.fencingToken === 1)).toBe(true);
      expect(calls).toHaveBeenCalledTimes(1);
      expect(state.executionQueue.pendingCount()).toBe(0);
    } finally { release.open(); model.mockRestore(); await state.stopWorker(); }
  }
);

it("times out an issued model call and settles its unknown usage with scenario time frozen", async () => {
  const entered = latch(), release = latch();
  const {runtime, clock, fireDue} = await fixture(undefined, {durationMs:200});
  await runtime.load("connector-outage");
  const state = runtime.state, repo = state.executionRepository;
  const calls = vi.spyOn(ScriptedModelAdapter.prototype,"invoke").mockImplementationOnce(async () => {
    entered.open(); await release.wait; return {outcome:{kind:"text",text:"Late response"}};
  });
  const execute = vi.spyOn(state.executionHandler,"execute");
  const settled = latch(), reconcile = repo.reconcileModelCall.bind(repo);
  const accounting = vi.spyOn(repo,"reconcileModelCall").mockImplementation(async (...args) => {
    const result = await reconcile(...args); settled.open(); return result;
  });
  try {
    const record = await state.executionService.create(daniel,workspace,investigator);
    const scope = {...record,executionId:record.id};
    const work = state.executionWorker.processNext();
    await entered.wait;
    const run = execute.mock.calls[0]![0];
    expect(await repo.isLeaseCurrent(run.lease)).toBe(true);
    expect(await repo.findById(record.id)).toMatchObject({status:"running",budget:{revision:1}});
    clock.advance(200); fireDue();
    expect(await work).toBe("processed");
    await settled.wait;
    expect(runtime.inspect().now).toBe(record.createdAt);
    expect(run.signal.aborted).toBe(true);
    expect(calls.mock.calls[0]![1].signal.aborted).toBe(true);
    expect(await repo.isLeaseCurrent(run.lease)).toBe(false);
    expect(await repo.findById(record.id)).toMatchObject({status:"failed",workerAttempts:1,terminalOutcome:{code:"EXECUTION_TIMEOUT"},
      budget:{revision:2,tokens:{unknownUsage:true,consumed:0}}});
    expect(accounting.mock.calls[0]?.[2]).toEqual({failure:"timeout",attempts:[{attempt:1,tokens:null,costUsdMicros:null}]});
    expect((await repo.listCheckpoints(scope,"")).length).toBeGreaterThan(0);
    expect(await repo.toolInvocations.listInvocations(scope)).toEqual([]);
    expect(repo.protectedResult(record,allowed)).toBeNull();
    expect(state.executionQueue.pendingCount()).toBe(0);
    release.open();
    await calls.mock.results[0]!.value;
    expect(calls).toHaveBeenCalledTimes(1);
    expect(repo.protectedResult(record,allowed)).toBeNull();
  } finally { release.open(); calls.mockRestore(); await state.stopWorker(); }
});

it("recovers a native checkpoint under a new fence without reissuing its committed model call", async () => {
  const paused = latch(), release = latch();
  let first = true;
  const {runtime, clock} = await fixture(undefined,{barrier:async stage => {
    if (first && stage === "after-model-commit") { first = false; paused.open(); await release.wait; }
  }});
  await runtime.load("connector-outage");
  const state = runtime.state, repo = state.executionRepository;
  const execute = vi.spyOn(state.executionHandler,"execute"), calls = vi.spyOn(ScriptedModelAdapter.prototype,"invoke");
  try {
    const record = await state.executionService.create(daniel,workspace,investigator);
    const scope = {...record,executionId:record.id};
    const work = state.executionWorker.processNext();
    await paused.wait;
    const stale = execute.mock.calls[0]![0];
    const checkpoint = await repo.latestCheckpoint(scope,"");
    expect(checkpoint?.fencingToken).toBe(1);
    clock.advance(30000); // Simulate worker loss: its renewal callback never ran.
    expect(await repo.isLeaseCurrent(stale.lease)).toBe(false);
    expect(await state.executionService.recoverQueued()).toBe(1);
    expect(await state.createExecutionWorker("replacement").processNext()).toBe("processed");
    const replacement = execute.mock.calls[1]![0];
    expect(replacement.checkpoint?.id).toBe(checkpoint?.id);
    expect(replacement.lease.fencingToken).toBe(2);
    expect(repo.remainingDuration(record)).toBe(record.effectiveLimits.maxDurationMs - 30000);
    const history = await repo.listCheckpoints(scope,"");
    expect(history.at(-1)?.fencingToken).toBe(2);
    expect(await repo.transition({...scope,expectedRevision:record.revision,status:"failed",
      terminalOutcome:{status:"failed",code:"EXECUTION_FAILED",message:"Retired worker"},occurredAt:record.createdAt,
      fence:stale.lease})).toMatchObject({status:"stale_lease"});
    release.open(); await work;
    expect(await repo.listCheckpoints(scope,"")).toEqual(history);
    expect(await repo.releaseLease(stale.lease)).toBe(false);
    expect(await repo.findById(record.id)).toMatchObject({status:"succeeded",workerAttempts:2});
    expect(repo.protectedResult(record,allowed)).toBeTruthy();
    expect(calls.mock.calls.map(([r]) => r.identity.modelCallId)).toEqual(["turn-1","turn-2","turn-3"]);
    const ledger = await repo.toolInvocations.listInvocations(scope);
    expect(ledger.map(row => row.tool.id)).toEqual(["lambda-list","lambda-config"]);
    for (const row of ledger) expect(row).toMatchObject({status:"succeeded",attempts:[{ordinal:1,fence:{fencingToken:2}}]});
    expect(await state.executionWorker.processNext()).toBe("idle");
    expect(state.executionQueue.pendingCount()).toBe(0);
    expect(runtime.inspect().now).toBe(record.createdAt);
  } finally { release.open(); calls.mockRestore(); await state.stopWorker(); }
});
it("recovers an abandoned fixed-scenario lease at its elapsed expiry", async () => {
  const {runtime, clock} = await fixture();
  await runtime.load("scout-anomaly");
  const {executionRepository: repo, executionQueue: queue, executionService, executionWorker} = runtime.state;
  try {
    const record = await executionService.create({...owner, principalId:"user-daniel"}, workspace,
      {agentProfileId:"agent-lambda-investigator", investigation:{question:"Check the checkout configuration."}});
    const scope = {...record, executionId:record.id};
    const message = await queue.receive();
    expect(message?.message).toMatchObject({executionId:record.id});
    const first = await repo.acquireLease(scope, "lost-worker", 100, allowed);
    if (first.status !== "acquired") throw Error("Expected a first lease");
    expect(await repo.transition({...scope, expectedRevision:1, status:"running", occurredAt:record.createdAt,
      terminalOutcome:null, fence:first.lease, authorise:allowed})).toMatchObject({status:"updated"});
    const now = runtime.inspect().now;
    clock.advance(50);
    const renewal = await repo.renewLease(first.lease, 100);
    expect(renewal?.fencingToken).toBe(1);
    clock.advance(99);
    expect(await executionService.recoverQueued()).toBe(0);
    clock.advance(1);
    expect(await repo.isLeaseCurrent(first.lease)).toBe(false);
    expect(await repo.renewLease(first.lease, 100)).toBeNull();
    expect(await executionService.recoverQueued()).toBe(1);
    expect(queue.pendingCount()).toBe(1);
    const acquire = vi.spyOn(repo,"acquireLease");
    expect(await executionWorker.processNext()).toBe("processed");
    expect(await acquire.mock.results[0]!.value).toMatchObject({status:"acquired",lease:{fencingToken:2}});
    expect(await repo.findById(record.id)).toMatchObject({workerAttempts:2, status:"failed",
      terminalOutcome:{code:"CHECKPOINT_REQUIRED"}});
    expect(await repo.listCheckpoints(scope,"")).toEqual([]);
    expect(await repo.toolInvocations.listInvocations(scope)).toEqual([]);
    expect(await repo.releaseLease(first.lease)).toBe(false);
    await queue.acknowledge(message!.deliveryId);
    expect(queue.pendingCount()).toBe(0);
    expect(runtime.inspect().now).toBe(now);
  } finally { await runtime.state.stopWorker(); }
});
it("serialises competing controls and reconciles a lost clock acknowledgement from the current revision",async()=>{
  const {runtime,pin,change} = await fixture();
  await runtime.load("retrieval-regression");
  const first = runtime.inspect();
  const cmd = {...pin(),operation:"advance" as const,milliseconds:300000};
  const outcomes = await Promise.allSettled([change(cmd),change(cmd)]);
  expect(outcomes.filter(o=>o.status==="fulfilled")).toHaveLength(1);
  expect(Date.parse(runtime.inspect().now)-Date.parse(first.now)).toBe(300000);
  await expect(change(cmd)).rejects.toThrow("changed");
  const audit = await runtime.state.identity.audit.listByOrganisation(owner.organisationId);
  expect(audit).toEqual(expect.arrayContaining([expect.objectContaining({action:"demo:advance",outcome:"denied",metadata:expect.objectContaining({reasonCode:"STALE_CONTROL"})})]));
  await expect(runtime.manage({...owner,principalId:"user-daniel"},allowed,{...pin(),operation:"clear-all"})).rejects.toThrow();
  expect(runtime.inspect().activeFaults).toEqual(first.activeFaults);
  const competing = {...pin(),operation:"reset" as const};
  expect((await Promise.allSettled([runtime.manage(owner,allowed,competing),runtime.manage(owner,allowed,competing)])).filter(o=>o.status==="fulfilled")).toHaveLength(1);
  expect(runtime.inspect()).toMatchObject({now:first.now,generation:first.generation+1,activeFaults:first.activeFaults});
  for(const ms of [-1,0,0.5,86400001]) expect(LabCommand.safeParse({...cmd,milliseconds:ms}).success).toBe(false);
});
it("keeps published references authorised while the synthetic retrieval index loses and recovers hits",async()=>{
  const {runtime,pin,change} = await fixture();
  await runtime.load("retrieval-regression");
  const maya = {...owner,principalId:"user-maya"}, ws="workspace-checkout";
  const [dataset] = await runtime.state.evaluation.listDatasets(maya,ws);
  const input = {datasetId:dataset!.id,datasetVersion:1,strategy:"lexical" as const,topK:1};
  const degraded = await runtime.state.evaluation.run(maya,ws,input);
  expect(degraded.aggregateMetrics?.hitRateAtK).toBe(0);
  await change({...pin(),operation:"clear",id:"retrieval-degradation"});
  const recovered = await runtime.state.evaluation.run(maya,ws,input);
  expect(recovered.aggregateMetrics?.hitRateAtK).toBe(1);
  expect((await runtime.state.evaluation.listRuns(maya,ws))).toHaveLength(2);
});
it("resets a held metrics dispatch without waiting for its provider and admits a fresh native Scout",async()=>{
  const provider = new SyntheticLambdaData(), entered=latch(), release=latch();
  const metrics = provider.metrics.bind(provider);
  const calls = vi.spyOn(provider,"metrics").mockImplementationOnce(async(ctx,query)=>{
    entered.open(); await release.wait; return metrics(ctx,query);
  });
  const {runtime,pin,change} = await fixture(provider);
  await runtime.load("scout-anomaly");
  const old = runtime.state;
  try {
    await change({...pin(),operation:"advance",milliseconds:900000});
    const retired = old.investigationContext().processQueued();
    await entered.wait;
    await runtime.manage(owner,allowed,{...pin(),operation:"reset"});
    const fresh = runtime.state;
    expect(fresh.simulationGeneration).toBe(old.simulationGeneration+1);
    release.open(); await retired;
    expect(await fresh.executionRepository.listByWorkspace(workspace)).toEqual([]);
    expect(fresh.executionQueue.pendingCount()).toBe(0);
    expect(calls).toHaveBeenCalledTimes(1);
    await change({...pin(),operation:"advance",milliseconds:900000});
    await fresh.investigationContext().processQueued();
    const [execution] = await fresh.executionRepository.listByWorkspace(workspace);
    expect(execution).toMatchObject({status:"succeeded",simulationGeneration:fresh.simulationGeneration});
    const daniel = {...owner,principalId:"user-daniel"};
    const triggers = (await fresh.triggers.list(daniel,workspace,allowed)).data;
    const id = triggers[0]!.id;
    expect((await fresh.triggers.history(daniel,workspace,id,allowed)).data).toHaveLength(1);
    const scout = (await fresh.scouts.inspect(daniel,workspace,id,allowed,"current")).data;
    expect(scout.readings).toHaveLength(1); expect(scout.episodes).toHaveLength(1);
    expect(calls).toHaveBeenCalledTimes(2); expect(fresh.executionQueue.pendingCount()).toBe(0);
  } finally {release.open(); await runtime.state.stopWorker();}
});
it("admits each due Scout once, deduplicates anomalous windows, and records recovery", async () => {
  const provider = new SyntheticLambdaData();
  const calls = vi.spyOn(provider, "metrics");
  const {runtime, pin, change} = await fixture(provider);
  await runtime.load("scout-anomaly");
  const state = runtime.state;
  const daniel = {...owner, principalId: "user-daniel"};
  const [trigger] = (await state.triggers.list(daniel, workspace, allowed)).data;
  const detail = () => state.scouts.inspect(daniel, workspace, trigger!.id, allowed, "current");
  const history = () => state.triggers.history(daniel, workspace, trigger!.id, allowed);
  try {
    await change({...pin(), operation:"advance", milliseconds:899999});
    expect((await history()).data).toHaveLength(0);
    for (const [i, ms] of [1, 900000, 900000].entries()) {
      await change({...pin(), operation:"advance", milliseconds:ms});
      await state.investigationContext().processQueued();
      await state.triggers.tick();
      expect((await history()).data).toHaveLength(i + 1);
      expect(calls).toHaveBeenCalledTimes(i + 1);
      expect(state.executionQueue.pendingCount()).toBe(0);
      const scout = (await detail()).data;
      expect(scout.readings).toHaveLength(i + 1);
      expect(scout.episodes).toHaveLength(1);
      expect(scout.episodes[0]).toMatchObject({state:i === 2 ? "recovered" : "open", anomalousCount:Math.min(i + 1, 2)});
    }
    expect(await state.executionRepository.listByWorkspace(workspace)).toHaveLength(3);
  } finally { await state.stopWorker(); }
});

it("advances only a currently visible occurrence and preserves a provider fault after consent withdrawal", async () => {
  const provider = new SyntheticLambdaData();
  const metrics = vi.spyOn(provider, "metrics");
  const {runtime, pin, change} = await fixture(provider);
  await runtime.load("scout-anomaly");
  const state = runtime.state, daniel = {...owner, principalId:"user-daniel"};
  try {
    const [trigger] = (await state.triggers.list(daniel, workspace, allowed)).data;
    if (!trigger?.input) throw Error("Missing authorised Scout trigger");
    const next = {operation:"advance-next" as const,workspaceId:workspace,triggerId:trigger.id,expectedTriggerRevision:trigger.revision};
    const before = runtime.inspect().now;
    await expect(change({...pin(), ...next})).rejects.toThrow();
    expect(runtime.inspect().now).toBe(before);
    await state.users.update(owner, daniel.principalId, {organisationRole:"organisation-owner"});
    await runtime.manage(daniel,allowed,{...pin(),...next});
    await state.investigationContext().processQueued();
    const first = (await state.triggers.history(daniel,workspace,trigger.id,allowed)).data;
    expect(first).toMatchObject([{triggerId:trigger.id,version:1,dueAt:trigger.nextDue,status:"dispatched"}]);
    expect(metrics).toHaveBeenCalledOnce();
    const consentId = trigger.input.consentIds[0]!;
    const bindings = (await state.connectorGovernance.inspect(owner,workspace,checkoutConnectorId,allowed)).data;
    const grant = bindings.grants.find(row => row.id === consentId)!;
    await state.connectorGovernance.revoke(owner,workspace,checkoutConnectorId,consentId,grant.revision,allowed);
    await change({...pin(),operation:"activate",rule:{id:"metrics-unavailable",remaining:1}});
    for (let i=0; i<2; i++) {
      await change({...pin(),operation:"advance",milliseconds:900000});
      await state.investigationContext().processQueued();
    }
    expect(metrics).toHaveBeenCalledOnce();
    expect(runtime.inspect().activeFaults).toEqual([{id:"metrics-unavailable",remaining:1}]);
    expect(await state.executionRepository.listByWorkspace(workspace)).toHaveLength(1);
  } finally { await state.stopWorker(); }
});

it("retains the current environment after candidate seeding fails and preserves host session lifetimes",async()=>{
  const {runtime,pin,change,clock} = await fixture();
  const old = runtime.state;
  const session = await old.authentication.login("olivia@example.test","Synthetic-demo-password-2026!","local","lab");
  const { ScoutService } = await import("@agentcontext/application");
  vi.spyOn(ScoutService.prototype,"configure").mockRejectedValueOnce(new Error("Fixture unavailable"));
  try { await expect(runtime.load("scout-anomaly")).rejects.toThrow("Fixture unavailable"); }
  finally { vi.restoreAllMocks(); }
  expect(runtime.state).toBe(old);
  expect(runtime.inspect()).toMatchObject({current:"healthy",generation:1});
  await change({...pin(),operation:"advance",milliseconds:86400000});
  expect((await old.authentication.authenticate(session.token)).id).toBe(owner.principalId);
  clock.advance(86400000);
  await expect(old.authentication.authenticate(session.token)).rejects.toThrow();
  await runtime.load("scout-anomaly");
  await expect(runtime.state.authentication.authenticate(session.token)).rejects.toThrow();
  expect(runtime.inspect().now).toBe(demoScenarios.find(s=>s.id==="scout-anomaly")!.initialTime);
  const fresh = runtime.state;
  const login = await fresh.authentication.login("olivia@example.test","Synthetic-demo-password-2026!","local","fixed-clock");
  await change({...pin(),operation:"advance",milliseconds:86400000});
  expect((await fresh.authentication.authenticate(login.token)).id).toBe(owner.principalId);
  const advanced = runtime.inspect().now;
  clock.advance(Date.parse(login.expiresAt) - clock.now().getTime());
  await expect(fresh.authentication.authenticate(login.token)).rejects.toThrow();
  clock.advance(-1000);
  await expect(fresh.authentication.authenticate(login.token)).rejects.toThrow();
  expect(runtime.inspect().now).toBe(advanced);
  await runtime.reset();
  await expect(runtime.state.authentication.authenticate(login.token)).rejects.toThrow();
  await runtime.state.stopWorker();
});
