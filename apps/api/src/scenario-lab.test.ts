import { expect,it,vi } from "vitest";
import { createDemoRuntime, demoOrganisationId, demoScenarios, VirtualClock } from "@agentcontext/demo-runtime";
import { checkoutConnectorId } from "@agentcontext/demo-runtime/agent-composition";
import { SyntheticLambdaData } from "@agentcontext/adapters-mock/execution";
import { LabCommand, type LabChange } from "@agentcontext/contracts";
import { simulatedGraphHandler } from "./simulated-graph";
import { latch, workspace } from "./graph-test-fixture";

const owner = {organisationId:demoOrganisationId,principalId:"user-olivia",requestId:"lab-test"};
const allowed = () => true;
async function fixture(provider = new SyntheticLambdaData()) {
  const clock = new VirtualClock(new Date("2026-01-15T09:00:00Z"));
  const hasher = {hash:async(value:string)=>value,verify:async(value:string,hash:string)=>value===hash};
  const runtime = await createDemoRuntime({clock,hasher,tokens:{...hasher,issue:async()=>{const token=crypto.randomUUID();return {token,tokenHash:token};}},
    syntheticLambdaData:provider, executionHandlerFactory:(catalog,tools,approvals,time,consume)=>simulatedGraphHandler(time,catalog,tools,undefined,approvals,undefined,consume)});
  const pin = () => ({expectedGeneration:runtime.state.simulationGeneration,expectedRevision:runtime.controlRevision()});
  const change = (command:LabChange) => runtime.manage(owner,allowed,command);
  return {runtime,pin,change,clock};
}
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
  await runtime.state.stopWorker();
});
