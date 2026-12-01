import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { AgentContextApiClient, AgentContextApiError } from "@agentcontext/api-client";
import { maximumAdvanceMs, type LabChange, type ControlVersion } from "@agentcontext/contracts";
import { useCurrentRead } from "./current-connector-read";
import { Dialog, ErrorMessage } from "./ui";

type Command = LabChange | (ControlVersion & {operation:"load";id:string}) | (ControlVersion & {operation:"reset"});
export default function ScenarioLab({client,workspace,organisationId,userId,replaceRealm,signOut,navigate}:{
  client:AgentContextApiClient; workspace:string|undefined; organisationId:string; userId:string; replaceRealm():void; signOut():void; navigate(name:string):void
}) {
  const cache = useQueryClient(), key = ["scenario-lab",organisationId,userId];
  const query = useCurrentRead(key,true,signal => client.listDemoScenarios(signal));
  const data = query.error ? undefined : query.data;
  const schedule = useCurrentRead(["lab-schedules",userId,workspace ?? "",String(data?.generation),String(data?.revision)],!!data && !!workspace,signal=>client.listTriggers(workspace!,signal));
  const next = schedule.data?.filter(t=>t.input && t.status === "active" && t.nextDue).sort((a,b)=>(a.input && a.nextDue || "").localeCompare(b.input && b.nextDue || ""))[0];
  const accounts = useQuery({queryKey:["scenario-accounts",organisationId,userId,data?.generation],
    queryFn:() => client.listUsers(),enabled:!!data?.canManage});
  const [resetReview,setResetReview] = useState<ControlVersion>();
  const [selected,setSelected] = useState("");
  const [category,setCategory] = useState("");
  const [fault,setFault] = useState("");
  const [repetitions,setRepetitions] = useState("1");
  const [custom,setCustom] = useState("30");
  const busy = useRef(false);
  const mutation = useMutation({
    mutationFn: async (cmd:Command) => {
      await cache.cancelQueries({queryKey:key});
      if (cmd.operation === "load") { await client.loadDemoScenario(cmd.id,{expectedGeneration:cmd.expectedGeneration,expectedRevision:cmd.expectedRevision}); replaceRealm(); }
      else if (cmd.operation === "reset") { await client.reset({expectedGeneration:cmd.expectedGeneration,expectedRevision:cmd.expectedRevision}); replaceRealm(); }
      else {
        const receipt = await client.changeScenarioLab(cmd);
        const operation = cmd.operation === "activate" ? "activate " + cmd.rule.id :
          cmd.operation === "clear" ? "clear " + cmd.id :
          cmd.operation === "advance" ? "advance " + cmd.milliseconds + " ms" : cmd.operation;
        return {operation, generation:receipt.generation, revision:receipt.revision};
      }
    },
    onSettled: async () => { await cache.invalidateQueries({queryKey:key}); busy.current = false; }
  });
  function send(cmd:Command) {
    if (busy.current) return;
    busy.current = true;
    mutation.mutate(cmd);
  }
  const scenarios = data?.scenarios.filter(s => !category || s.category === category) ?? [];
  const selectedScenario = scenarios.find(s => s.id === selected) ?? scenarios.find(s => s.id === data?.current) ?? scenarios[0];
  const current = data?.scenarios.find(s => s.id === data.current);
  const pin = {expectedGeneration:data?.generation ?? 0,expectedRevision:data?.revision ?? 0};
  const chosenFault = data?.supportedFaults.find(id => id === fault) ?? data?.supportedFaults[0];
  const minutes = Number(custom), count = Number(repetitions);
  const receipt = mutation.data;
  const acknowledged = receipt && data && receipt.generation === data.generation && receipt.revision === data.revision;
  function advance(value:number) { send({...pin,operation:"advance",milliseconds:value*60000}); }
  return <section aria-label="Scenario Lab" className="stack">
    <h2>Scenario Lab</h2>
    <p>Use synthetic credentials only. Loading or resetting signs out everyone in this environment. Clock and fault changes affect shared jobs and provider requests.</p>
    <button className="secondary" onClick={signOut}>Sign out to switch user</button>
    {query.isLoading && <p role="status">Reading simulation controls…</p>}
    {query.error instanceof AgentContextApiError && query.error.details.code === "FORBIDDEN"
      ? <p>Only organisation owners can inspect and change demo scenarios.</p> : <ErrorMessage error={query.error}/>}
    <ErrorMessage error={mutation.error}/>
    {data && current && <fieldset className="stack lab-controls" disabled={mutation.isPending}>
      <legend>{data.mode} mode · Generation {data.generation} · Revision {data.revision}</legend>
      <div className="card stack"><h3>Scenario library</h3>
        <p>Current scenario: <strong>{current.name}</strong></p>
        <label>Category<select value={category} onChange={e=>setCategory(e.target.value)}>
          <option value="">All categories</option>{[...new Set(data.scenarios.map(s=>s.category))].map(c=><option key={c}>{c}</option>)}</select></label>
        <label>Scenario<select value={selectedScenario?.id ?? ""} onChange={e=>setSelected(e.target.value)}>
          {scenarios.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
        {selectedScenario && <><p>{selectedScenario.description}</p>
          <p>Journey modes · {selectedScenario.modes.join(", ")} | Manifest v{selectedScenario.version}</p>
          {!selectedScenario.modes.includes(data.mode) && <p>This journey requires the simulated API for native execution evidence.</p>}
          <p>Fixture personas · {selectedScenario.personas.map(p=>p.replace("user-","")).join(", ")}. {selectedScenario.workspaces.join(", ")}</p>
          <ol>{selectedScenario.steps.map(step=><li key={step}>{step}</li>)}</ol><p>Expected outcome · {selectedScenario.expected}</p>
          <button onClick={()=>{if(window.confirm("Load " + selectedScenario.name + ", restore fixtures and sign out all users?"))
            send({...pin,operation:"load",id:selectedScenario.id});}}>Load scenario</button></>}
      </div>
      <div className="card stack"><h3>Operational clock</h3><time dateTime={data.now}>{data.now}</time>
        <div className="actions">{[[5,"5 minutes"],[15,"15 minutes"],[60,"1 hour"],[1440,"1 day"]].map(([n,name])=>
          <button key={n} onClick={()=>advance(Number(n))}>Advance {name}</button>)}</div>
        <label>Custom minutes<input type="number" min="1" max={maximumAdvanceMs/60000} value={custom} onChange={e=>setCustom(e.target.value)}/></label>
        <button disabled={!Number.isInteger(minutes)||minutes<1||minutes>maximumAdvanceMs/60000} onClick={()=>advance(minutes)}>Advance custom interval</button>
        {next?.input && next.nextDue && workspace && <div><p>Your next scheduled occurrence · {next.nextDue}</p>
          <button onClick={()=>schedule.isCurrent() && send({...pin,operation:"advance-next",workspaceId:workspace,triggerId:next.id,expectedTriggerRevision:next.revision})}>Advance to my next occurrence</button></div>}
        <p>Each advance checks due triggers. Admitted work continues in the execution worker.</p>
        <div className="actions">{["Triggers","Scouts","Executions","Trace Explorer"].map(name=><button className="secondary" key={name} onClick={()=>navigate(name)}>Open {name}</button>)}</div>
      </div>
      <div className="card stack"><h3>Synthetic faults</h3>
        <label>Provider fault<select value={chosenFault ?? ""} onChange={e=>setFault(e.target.value)}>
          {data.supportedFaults.map(id=><option key={id}>{id}</option>)}</select></label>
        <label>Matching attempts<select value={repetitions} onChange={e=>setRepetitions(e.target.value)}>
          {Array.from({length:32},(_,i)=>i+1).map(n=><option key={n}>{n}</option>)}<option value="persistent">Until cleared</option></select></label>
        <button disabled={!chosenFault} onClick={()=>chosenFault && send({...pin,operation:"activate",rule:{id:chosenFault,remaining:repetitions==="persistent"?null:count}})}>Activate fault</button>
        <h4>Active faults</h4>{data.activeFaults.length ? <ul>{data.activeFaults.map(r=><li key={r.id}>{r.id} · {r.remaining===null?"until cleared":r.remaining+" remaining"} <button className="secondary" onClick={()=>send({...pin,operation:"clear",id:r.id})}>Clear {r.id}</button></li>)}</ul> : <p>No active faults.</p>}
        <div className="actions"><button className="secondary" disabled={!data.activeFaults.length} onClick={()=>send({...pin,operation:"clear-all"})}>Clear all faults</button>
        <button className="secondary" onClick={()=>send({...pin,operation:"defaults"})}>Restore default faults</button></div>
        <p>After clearing a fault, use the original workflow to retry or reconcile the operation.</p>
      </div>
      <div className="card stack"><h3>Recent control activity</h3>
        {data.activity.length ? <ol>{data.activity.map(item=><li key={item.revision}>{item.operation} · {item.timestamp}</li>)}</ol>:<p>No control changes in this generation.</p>}
        <button className="secondary" onClick={()=>void query.refetch()}>Refresh control state</button>
        <p>Reset restores this scenario’s operational fixtures. Persistent identities, organisation policies and ownership audit events survive.</p>
        <button className="secondary" onClick={()=>setResetReview(pin)}>Reset demo</button>
      </div>
      {accounts.data && <details className="card" open><summary>Available accounts</summary>
        <ul>{accounts.data.map(u=><li key={u.id}>{u.displayName} · {u.email} · {u.status}</li>)}</ul></details>}
    </fieldset>}
    {data && resetReview && <Dialog title="Reset this shared scenario?" onClose={()=>setResetReview(undefined)}>
      <p>Restore {current?.name} and sign out every user. Executions, schedules and fault changes in generation {resetReview.expectedGeneration} will be retired.</p>
      <div className="actions"><button className="secondary" onClick={()=>setResetReview(undefined)}>Cancel</button>
        <button onClick={()=>{setResetReview(undefined);send({...resetReview,operation:"reset"});}}>Confirm reset</button></div>
    </Dialog>}
    <p role="status">{mutation.isPending ? "Applying control…" : acknowledged &&
      `Acknowledged ${receipt.operation} · Generation ${receipt.generation} · Revision ${receipt.revision}`}</p>
  </section>;
}
