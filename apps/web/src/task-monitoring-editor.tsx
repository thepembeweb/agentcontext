import type { AgentContextApiClient } from "@agentcontext/api-client";
import { taskConditionMetrics, taskMetricUnits, taskMonitoringLimits } from "@agentcontext/contracts";
import type { TaskConfiguration } from "./task-intent";
import { useCommand } from "./triggers";

type Condition = TaskConfiguration["condition"];
type Predicate = Exclude<Condition, { kind: "unconditional" }>;
type Threshold = Extract<Predicate, { kind: "threshold" }>;
type Policy = TaskConfiguration["notificationPolicy"];
type Stop = TaskConfiguration["stopRule"];

export const taskMetricLabels = { "lambda.duration.p95": "Lambda p95 duration", "lambda.errorRate": "Lambda error rate" } as const;
export const taskPolicyLabels = {
  none: "No notification delivery", first_match: "First match", on_transition: "On transition into match",
  on_match: "On match with cooldown", recurring_report: "Recurring report"
} as const;
const explanations = {
  none: "Run the investigation without sending a notification.",
  first_match: "Notify once for the first match of this version.",
  on_transition: "Notify when the condition enters a matching episode. A definitive no-match ends the episode.",
  on_match: "Notify on an eligible match after the cooldown.",
  recurring_report: "Deliver an attributed report for each eligible scheduled occurrence."
} as const;
const operatorLabels = { gt: "Greater than", gte: "Greater than or equal", lt: "Less than", lte: "Less than or equal", eq: "Equal" } as const;
const threshold = (): Threshold => ({ kind: "threshold", metric: "lambda.duration.p95", unit: "ms", operator: "gt", value: NaN });
const initialQuietHours = { timeZone: "", start: "", end: "" };

export function taskScheduleKinds(condition: Condition, policy: Policy, stop: Stop) {
  const kinds: TaskConfiguration["trigger"]["schedule"]["kind"][] = ["interval", "calendar"];
  if (policy.kind !== "recurring_report" && stop.kind !== "after_match") kinds.push("once");
  if (condition.kind === "unconditional" && policy.kind === "none") kinds.push("webhook");
  return kinds;
}

export function taskPolicyKinds(condition: Condition, schedule: string): Policy["kind"][] {
  if (schedule === "webhook") return ["none"];
  if (condition.kind !== "unconditional") return ["none", "first_match", "on_transition", "on_match"];
  return schedule === "interval" || schedule === "calendar" ? ["none", "recurring_report"] : ["none"];
}

export function taskStopAllowed(condition: Condition, policy: Policy, schedule: string) {
  return condition.kind !== "unconditional" && policy.kind !== "none" && (schedule === "interval" || schedule === "calendar");
}

export function thresholdInput(value: number, unit: Threshold["unit"]) {
  return unit === "ratio" ? value / 100 : value;
}

function predicateOf(kind: Predicate["kind"], previous?: Predicate): Predicate {
  if (kind === "threshold") return previous?.kind === "threshold" ? previous : threshold();
  return { kind, predicates: previous && previous.kind !== "threshold" ? previous.predicates : [previous ?? threshold(), threshold()] };
}

function ConditionFields({ value, update, depth = 1, remaining }: {
  value: Condition; update(condition: Condition): void; depth?: number; remaining: number;
}) {
  const grouped = value.kind === "all" || value.kind === "any";
  const canGroup = depth < taskMonitoringLimits.depth &&
    (grouped || remaining > 0 || (depth === 1 && value.kind === "unconditional"));
  return <>
    <label>{depth === 1 ? "Condition" : "Predicate type"}
      <select value={value.kind} onChange={event => {
        const kind = event.target.value as Condition["kind"];
        update(kind === "unconditional" ? { kind } : predicateOf(kind, value.kind === "unconditional" ? undefined : value));
      }}>
        {depth === 1 && <option value="unconditional">Unconditional</option>}
        <option value="threshold">Threshold</option>
        {canGroup && <><option value="all">ALL predicates</option><option value="any">ANY predicate</option></>}
      </select>
    </label>
    {value.kind === "threshold" && <div className="panel-grid">
      <label>Metric<select value={value.metric} onChange={event => {
        const metric = event.target.value as Threshold["metric"];
        update({ ...value, metric, unit: taskMetricUnits[metric], value: NaN });
      }}>
        {Object.entries(taskMetricLabels).map(([metric, label]) => <option key={metric} value={metric}>{label}</option>)}
      </select></label>
      <label>Operator<select value={value.operator} onChange={event => update({ ...value, operator: event.target.value as Threshold["operator"] })}>
        {Object.entries(operatorLabels).map(([operator, label]) => <option key={operator} value={operator}>{label}</option>)}
      </select></label>
      <label>{value.unit === "ratio" ? "Threshold (%)" : "Threshold (ms)"}
        <input type="number" step="any" min={0} max={value.unit === "ratio" ? 100 : undefined} required
          value={!Number.isFinite(value.value) ? "" : value.unit === "ratio" ? value.value * 100 : value.value}
          onChange={event => update({ ...value, value: thresholdInput(event.target.valueAsNumber, value.unit) })} />
      </label>
    </div>}
    {grouped && <>
      {value.predicates.map((predicate, index) => <fieldset className="stack" key={index}>
        <legend>Predicate {index + 1}</legend>
        <ConditionFields value={predicate} depth={depth + 1} remaining={remaining} update={next => {
          if (next.kind !== "unconditional") update({ ...value, predicates: value.predicates.map((row, i) => i === index ? next : row) });
        }} />
        {value.predicates.length > 2 && <button className="secondary" type="button"
          onClick={() => update({ ...value, predicates: value.predicates.filter((_, i) => i !== index) })}>Remove predicate {index + 1}</button>}
      </fieldset>)}
      <button className="secondary" type="button" disabled={remaining <= 0}
        onClick={() => update({ ...value, predicates: [...value.predicates, threshold()] })}>Add predicate</button>
    </>}
  </>;
}

export function TaskMonitoringEditor({ client, ws, current, origin, condition, policy, stop, schedule, setCondition, setPolicy, setStop,
  setCreatingDestination, destinationChosen, setDestinationChosen }: {
  client: AgentContextApiClient; ws: string; current(): boolean;
  origin?: { agentProfileId: string; generation: number } | undefined;
  condition: Condition; policy: Policy; stop: Stop; schedule: string;
  setCondition(value: Condition): void; setPolicy(value: Policy): void; setStop(value: Stop): void;
  setCreatingDestination(value: boolean): void;
  destinationChosen: boolean; setDestinationChosen(value: boolean): void;
}) {
  const command = useCommand(() => {}, "Could not create the private conversation. Review the destination before continuing.");
  const canCondition = schedule !== "webhook";
  const policyKinds = taskPolicyKinds(condition, schedule);
  const stopAllowed = taskStopAllowed(condition, policy, schedule);
  const delivery = policy.kind === "none" ? undefined : policy;

  function changeCondition(next: Condition) {
    setCondition(next);
    if (!taskPolicyKinds(next, schedule).includes(policy.kind)) changePolicy("none");
    if (!taskStopAllowed(next, policy, schedule)) setStop({ kind: "schedule" });
  }

  function changePolicy(kind: Policy["kind"]) {
    if (kind === "none") {
      setPolicy({ kind });
      setStop({ kind: "schedule" });
      setDestinationChosen(false);
      return;
    }
    const destination = delivery?.destination ?? { kind: "collection" };
    const quietHours = delivery?.quietHours;
    setPolicy(kind === "on_match" ? { kind, destination, quietHours, cooldownMinutes: policy.kind === "on_match" ? policy.cooldownMinutes : 60 } :
      { kind, destination, quietHours });
  }

  function createConversation() {
    if (!delivery || !current()) return;
    void command.submit(async signal => {
      setCreatingDestination(true);
      try {
        const conversation = await client.createNotificationConversation(ws, signal, origin);
        if (!signal.aborted && (!origin || (conversation.origin?.generation === origin.generation && conversation.origin.agentProfileId === origin.agentProfileId))) {
          setPolicy({ ...delivery, destination: { kind: "conversation", conversationId: conversation.id } });
          setDestinationChosen(true);
        }
      } finally {
        setCreatingDestination(false);
      }
    });
  }

  return <fieldset className="stack" disabled={command.busy}>
    <legend>Condition and delivery</legend>
    {canCondition ? <ConditionFields value={condition} update={changeCondition}
      remaining={taskMonitoringLimits.predicates - taskConditionMetrics(condition).length} /> :
      <p>Authenticated demo webhooks run unconditionally with no delivery.</p>}
    <label>Notification policy<select value={policy.kind} onChange={event => changePolicy(event.target.value as Policy["kind"])}>
      {policyKinds.map(kind => <option key={kind} value={kind}>{taskPolicyLabels[kind]}</option>)}
    </select></label>
    <p>{explanations[policy.kind]}</p>
    {policy.kind === "on_match" && <label>Cooldown (minutes)<input type="number" min={1} required
      value={Number.isFinite(policy.cooldownMinutes) ? policy.cooldownMinutes : ""}
      onChange={event => setPolicy({ ...policy, cooldownMinutes: event.target.valueAsNumber })} /></label>}
    {delivery && <>
      <div className="stack">
        <strong>Notification destination</strong>
        <p>{!destinationChosen ? "Choose a destination" : delivery.destination.kind === "collection" ? "Notification collection" :
          `Private notification conversation · ${delivery.destination.conversationId}`}</p>
        <div className="actions">
          {(!destinationChosen || delivery.destination.kind === "conversation") && <button className="secondary" type="button" onClick={() => {
            setPolicy({ ...delivery, destination: { kind: "collection" } });
            setDestinationChosen(true);
          }}>Use notification collection</button>}
          <button className="secondary" type="button" onClick={createConversation}>
            {command.busy ? "Selecting conversation…" : origin ? "Use this My Agents conversation" : "Create and select private conversation"}
          </button>
        </div>
        {origin && <small>Choosing this chat creates or reuses your private destination. Confirm the task separately after review.</small>}
        {command.error && <p role="alert">{command.error}</p>}
      </div>
      <label className="check-row"><input type="checkbox" checked={!!delivery.quietHours}
        onChange={event => setPolicy({ ...delivery, quietHours: event.target.checked ? initialQuietHours : undefined })} /> Defer delivery during quiet hours</label>
      {delivery.quietHours && <div className="panel-grid">
        {(["timeZone", "start", "end"] as const).map(field => <label key={field}>
          {field === "timeZone" ? "Quiet hours IANA timezone" : field === "start" ? "Quiet hours start" : "Quiet hours end"}
          <input required type={field === "timeZone" ? "text" : "time"} value={delivery.quietHours![field]}
            onChange={event => setPolicy({ ...delivery, quietHours: { ...delivery.quietHours!, [field]: event.target.value } })} />
        </label>)}
        <p>Delivery waits until the quiet period ends.</p>
      </div>}
    </>}
    <label>Stop rule<select value={stop.kind} onChange={event => setStop({ kind: event.target.value as Stop["kind"] })}>
      <option value="schedule">Continue according to schedule</option>
      {stopAllowed && <option value="after_match">Complete after first eligible match</option>}
    </select></label>
    {stop.kind === "after_match" && <p>The task completes when the notification intent is committed. Delivery may still be pending, deferred, retrying, blocked or failed.</p>}
  </fieldset>;
}
