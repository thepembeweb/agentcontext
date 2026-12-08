import { useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { FaultRule, LabCommand, maximumAdvanceMs, type LabSnapshot } from "@agentcontext/contracts";
import { useCurrentRead } from "./current-connector-read";
import { controlPin, ownerControlsOnly, type ScenarioCommand, type ScenarioControl } from "./scenario-control";
import { Dialog, ErrorMessage } from "./ui";

export type LabScenario = LabSnapshot["scenarios"][number];
type Controls = { data: LabSnapshot; send(command: ScenarioCommand): void };

export function ScenarioLibrary({ data, onLoad }: { data: LabSnapshot; onLoad(scenario: LabScenario): void }) {
  const [selected, setSelected] = useState("");
  const [category, setCategory] = useState("");
  const scenarios = data.scenarios.filter(scenario => !category || scenario.category === category);
  const current = data.scenarios.find(scenario => scenario.id === data.current);
  const choice = scenarios.find(scenario => scenario.id === selected) ??
    scenarios.find(scenario => scenario.id === data.current) ?? scenarios[0];
  const variant = data.qa?.variants.find(item => item.scenarioId === choice?.id);

  return <>
    <p>Current scenario: <strong>{current?.name ?? data.current}</strong></p>
    <label>Category<select value={category} onChange={event => setCategory(event.target.value)}>
      <option value="">All categories</option>
      {[...new Set(data.scenarios.map(scenario => scenario.category))].map(name => <option key={name}>{name}</option>)}
    </select></label>
    <label>Scenario<select value={choice?.id ?? ""} onChange={event => setSelected(event.target.value)}>
      {scenarios.map(scenario => <option key={scenario.id} value={scenario.id}>{scenario.name}</option>)}
    </select></label>
    {choice && <>
      <p>{choice.description}</p>
      <p>Journey modes · {choice.modes.join(", ")} · Manifest v{choice.version}</p>
      {!choice.modes.includes(data.mode) && <p>Fixtures can be loaded in {data.mode} mode. Native execution for this journey requires the simulated API.</p>}
      {variant && <p>Configured profile variant · {variant.purpose} · {variant.modes.join(", ")}</p>}
      <p>Fixture personas · {choice.personas.map(persona => persona.replace("user-", "")).join(", ")}</p>
      <p>Fixture workspaces · {choice.workspaces.length ? choice.workspaces.join(", ") : "None"}</p>
      <ol>{choice.steps.map(step => <li key={step}>{step}</li>)}</ol>
      <p>Expected outcome · {choice.expected}</p>
      <button type="button" onClick={() => onLoad(choice)}>Load scenario</button>
    </>}
  </>;
}

type Replacement = Extract<ScenarioCommand, { operation: "load" | "reset" }>;
export type ReplacementReview = { command: Replacement; name: string };

export function ReplacementDialog({ review, busy, onClose, send }: {
  review: ReplacementReview; busy: boolean; onClose(): void; send(command: ScenarioCommand): void;
}) {
  const reset = review.command.operation === "reset";
  return <Dialog title={reset ? "Reset this shared scenario?" : "Load this shared scenario?"} onClose={onClose}>
    <p>{reset ? "Reset" : "Load"} <strong>{review.name}</strong> from generation {review.command.expectedGeneration},
      revision {review.command.expectedRevision}.</p>
    <p>This replaces operational fixtures, retires in-flight work and invalidates all sessions in this environment.
      Persistent isolated identities and applicable organisation policies remain. Sign in normally afterward.</p>
    <div className="actions">
      <button type="button" className="secondary" onClick={onClose}>Cancel</button>
      <button type="button" disabled={busy} onClick={() => { onClose(); send(review.command); }}>
        {reset ? "Confirm reset" : "Confirm load"}
      </button>
    </div>
  </Dialog>;
}

const increments = [[5, "5 minutes"], [15, "15 minutes"], [60, "1 hour"], [1440, "1 day"]] as const;
const clockPages = ["Triggers", "Scouts", "Tasks", "Executions", "Notifications", "Trace Explorer"];

export function OperationalClock({ data, send, client, userId, workspace, navigate, canNavigate }: Controls & {
  client: AgentContextApiClient; userId: string; workspace: string | undefined;
  navigate(name: string): void; canNavigate(name: string): boolean;
}) {
  const [custom, setCustom] = useState("30");
  const schedule = useCurrentRead(["lab-schedules", userId, workspace ?? "", String(data.generation), String(data.revision)],
    !!workspace, signal => client.listTriggers(workspace!, signal), { shared: true });
  const next = schedule.data?.filter(trigger => trigger.input !== null).filter(trigger => trigger.status === "active" && trigger.nextDue)
    .sort((a, b) => (a.nextDue ?? "").localeCompare(b.nextDue ?? ""))[0];
  const pin = controlPin(data);
  const minutes = Number(custom);
  const customCommand = LabCommand.safeParse({ ...pin, operation: "advance", milliseconds: minutes * 60000 });
  const validCustom = Number.isInteger(minutes) && customCommand.success;
  const nextDelay = next?.nextDue ? Date.parse(next.nextDue) - Date.parse(data.now) : 0;
  const nextInRange = nextDelay > 0 && nextDelay <= maximumAdvanceMs;

  return <>
    <p>Operational time (UTC) · <time dateTime={data.now}>{data.now}</time></p>
    <div className="actions">{increments.map(([minutes, name]) =>
      <button type="button" key={minutes} onClick={() => send({ ...pin, operation: "advance", milliseconds: minutes * 60000 })}>
        Advance {name}
      </button>)}</div>
    <label>Custom minutes<input type="number" min="1" max={maximumAdvanceMs / 60000} step="1" value={custom}
      onChange={event => setCustom(event.target.value)} /></label>
    <button type="button" disabled={!validCustom} onClick={() => {
      if (validCustom) send(customCommand.data);
    }}>Advance custom interval</button>
    {!validCustom && <p>Enter whole minutes between 1 and {maximumAdvanceMs / 60000}.</p>}
    {workspace && next?.nextDue ? <div>
      <p>Your next scheduled occurrence · {next.nextDue}</p>
      {!nextInRange && <p>The occurrence must be within the next day.</p>}
      <button type="button" disabled={!nextInRange} onClick={() => {
        if (schedule.isCurrent()) send({ ...pin, operation: "advance-next", workspaceId: workspace,
          triggerId: next.id, expectedTriggerRevision: next.revision });
      }}>Advance to my next occurrence</button>
    </div> : <p>To advance to a scheduled occurrence, select an agent workspace where you can read an active scheduled trigger.</p>}
    <p>Advancing can admit due synthetic work and produce Scout observations, notifications and execution evidence.
      Use the feature pages to check progress. Authentication and elapsed execution use the host clock.</p>
    <div className="actions">{clockPages.filter(canNavigate).map(name =>
      <button type="button" className="secondary" key={name} onClick={() => navigate(name)}>Open {name}</button>)}</div>
  </>;
}

export function SyntheticFaults({ data, send }: Controls) {
  const [fault, setFault] = useState("");
  const [repetitions, setRepetitions] = useState("1");
  const pin = controlPin(data);
  const chosen = data.supportedFaults.find(id => id === fault) ?? data.supportedFaults[0];
  const rule = FaultRule.safeParse({ id: chosen, remaining: repetitions === "persistent" ? null : Number(repetitions) });

  return <>
    <label>Provider fault<select value={chosen ?? ""} onChange={event => setFault(event.target.value)}>
      {data.supportedFaults.map(id => <option key={id}>{id}</option>)}
    </select></label>
    <label>Matching attempts<select value={repetitions} onChange={event => setRepetitions(event.target.value)}>
      {Array.from({ length: FaultRule.shape.remaining.unwrap().maxValue ?? 0 }, (_, index) => index + 1)
        .map(count => <option key={count}>{count}</option>)}
      <option value="persistent">Until cleared</option>
    </select></label>
    <button type="button" disabled={!rule.success} onClick={() => {
      if (rule.success) send({ ...pin, operation: "activate", rule: rule.data });
    }}>Activate fault</button>
    <h4>Active faults</h4>
    {data.activeFaults.length ? <ul>{data.activeFaults.map(rule =>
      <li key={rule.id}>{rule.id} · {rule.remaining === null ? "until cleared" : rule.remaining + " remaining"}{" "}
        <button type="button" className="secondary" onClick={() => send({ ...pin, operation: "clear", id: rule.id })}>
          Clear {rule.id}
        </button>
      </li>)}</ul> : <p>No active faults.</p>}
    <div className="actions">
      <button type="button" className="secondary" disabled={!data.activeFaults.length} onClick={() => send({ ...pin, operation: "clear-all" })}>
        Clear all faults
      </button>
      <button type="button" className="secondary" onClick={() => send({ ...pin, operation: "defaults" })}>
        Restore default faults
      </button>
    </div>
    <p>Restoring defaults can reactivate scenario faults. Inspect the original workflow for failure evidence.
      After clearing a fault, start a fresh attempt through that workflow.</p>
  </>;
}

export function ControlActivity({ data }: { data: LabSnapshot }) {
  return data.activity.length ? <ol>{data.activity.map(item => <li key={item.revision}>
    {item.operation} · {item.timestamp} · Generation {data.generation} · Revision {item.revision}
  </li>)}</ol> : <p>No control changes in this generation.</p>;
}

export function ControlStatus({ control }: { control: ScenarioControl }) {
  const receipt = control.acknowledged;
  return <>
    {control.denied ? <p>{ownerControlsOnly}</p> : <ErrorMessage error={control.error} />}
    <p role="status">{control.pending ? "Applying control…" : receipt
      ? `Acknowledged ${receipt.operation} · Generation ${receipt.generation} · Revision ${receipt.revision}`
      : control.loading ? "Reading simulation controls…" : null}</p>
  </>;
}
