import { expect,it } from "vitest";
import { createScriptedModelGateway, demoModelScenario } from "./model-gateway";
import { ScenarioControls } from "./scenario-controls";
import { demoScenarios, validateScenarioRegistry } from "./scenario-manifests";
import { OperationalClock } from "./virtual-clock";
import type { FaultName } from "@agentcontext/contracts";

const clock = {now:()=>new Date("2026-01-15T12:00:00.000Z")};
it("rejects incomplete, duplicate and dangling fixture references",()=>{
  expect(()=>validateScenarioRegistry(demoScenarios.slice(1))).toThrow();
  expect(()=>validateScenarioRegistry([...demoScenarios,demoScenarios[0]])).toThrow();
  for (const patch of [{workspaces:["missing"]},{personas:["missing"]},{version:0},{extra:"code"}])
    expect(()=>validateScenarioRegistry([{...demoScenarios[0],...patch},...demoScenarios.slice(1)])).toThrow();
});
it("never rolls operational time back, limits advances and fails closed on invalid samples",()=>{
  let time=clock.now().getTime();
  const ticking = new OperationalClock({now:()=>new Date(time)},null);
  ticking.advance(300000);
  const high = ticking.now().getTime();
  time -= 600000;
  expect(ticking.now().getTime()).toBe(high);
  expect(()=>ticking.advance(-1)).toThrow();
  expect(()=>ticking.advance(86400001)).toThrow();
  ticking.advance(60000); expect(ticking.now().getTime()).toBe(high+60000);
  time = NaN; expect(ticking.now().getTime()).toBeNaN();
});
it.each([
  ["model-timeout","failure","timeout"],["model-unavailable","failure","provider_unavailable"],
  ["model-refusal","refusal",undefined],["model-invalid-output","failure","invalid_structured_output"],
  ["model-missing-usage","failure","usage_unavailable"]
] as const)("consumes %s at model dispatch and retains the gateway accounting",async(id,kind,code)=>{
  const controls = new ScenarioControls("healthy",1,clock,"simulated",()=>true);
  controls.change({operation:"activate",expectedGeneration:1,expectedRevision:0,rule:{id,remaining:1}});
  const {request,assignment} = demoModelScenario("structured","run","turn-1");
  const gateway = createScriptedModelGateway({clock,assignments:[assignment],consume:(fault:FaultName)=>controls.consume(fault)});
  const limits = {policy:{maxRetries:0},remaining:{maxTotalTokens:100}};
  const denied = await gateway.invoke(request,{...limits,dispatchGuard:async()=>()=>{throw Error("Denied");}});
  expect(denied.attempts.every(a=>a.usage===undefined)).toBe(true);
  expect(controls.snapshot().activeFaults).toEqual([{id,remaining:1}]);
  const result = await gateway.invoke(request,limits);
  expect(result.outcome).toMatchObject({kind,...(code && {code})});
  expect(result.attempts).toHaveLength(1);
  expect(result.usage?.totalTokens).toBe(["model-timeout","model-missing-usage"].includes(id)?undefined:1);
  expect(controls.snapshot().activeFaults).toEqual([]);
  expect((await gateway.invoke(request,limits)).outcome.kind).toBe("structured");
});
