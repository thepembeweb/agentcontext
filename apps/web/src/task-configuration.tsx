import { useState, type FormEvent } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { AgentTaskConfigurationDto, TriggerScheduleDto } from "@agentcontext/contracts";
import { scheduleLabel, weekdays } from "./triggers";
import { lambdaTaskQuestion, type MonitoringSuggestion, type ScheduleSuggestion, type TaskConfiguration } from "./task-intent";
import { TaskMonitoringEditor, taskMetricLabels, taskPolicyLabels, taskScheduleKinds } from "./task-monitoring-editor";

export type TaskOptions = Awaited<ReturnType<AgentContextApiClient["getTaskOptions"]>>;
type Choice = TaskOptions["choices"][number];
type Budgets = TaskConfiguration["requestedBudgets"];
type Review = Awaited<ReturnType<AgentContextApiClient["reviewTask"]>>;
export type TaskSeed = { monitoring?: MonitoringSuggestion | undefined; procedure: string; schedule: ScheduleSuggestion | undefined; name?: string | undefined; question?: string | undefined };

const budgetFields: [keyof Budgets, string][] = [
  ["maxSteps", "Steps"], ["maxToolInvocations", "Tool invocations"], ["maxDurationMs", "Duration (ms)"],
  ["maxRetries", "Retries"], ["maxTotalTokens", "Tokens"], ["maxCostUsdMicros", "Cost (USD micros)"]
];
const defaults: Budgets = { maxSteps: 20, maxToolInvocations: 5, maxDurationMs: 15_000, maxRetries: 0 };
function choiceKey(choice: Pick<Choice, "consentIds">) { return choice.consentIds.join("/"); }

const operators = { gt: ">", gte: "≥", lt: "<", lte: "≤", eq: "=" } as const;

export function taskConditionLabel(condition: TaskConfiguration["condition"]): string {
  if (condition.kind === "unconditional") return "Unconditional";
  if (condition.kind === "threshold") return `${taskMetricLabels[condition.metric]} ${operators[condition.operator]} ${condition.value} ${condition.unit}`;
  return `${condition.kind === "all" ? "All" : "Any"} of (${condition.predicates.map(taskConditionLabel).join(", ")})`;
}

export function taskNotificationLabel(policy: TaskConfiguration["notificationPolicy"]) {
  if (policy.kind === "none") return taskPolicyLabels.none;
  const destination = policy.destination.kind === "collection" ? "Notification collection" : "Private notification conversation";
  return `${taskPolicyLabels[policy.kind]} · ${destination}`;
}

function suggestedChoice(choices: Choice[], procedure: string) {
  const words = new Set(procedure.toLowerCase().match(/[a-z0-9_-]+/gu));
  const region = procedure.match(/\b[a-z]{2}-(?:[a-z]+-)+\d\b/iu)?.[0];
  const matches = choices.filter(choice => words.has(choice.resource.split(":").at(-1)!.toLowerCase()) && (!region || choice.region === region));
  return matches.length === 1 ? matches[0] : undefined;
}

export function TaskConfigurationForm({ options, profile, original, seed, nextTime, busy, review, consent, monitoringEditor }: {
  options: TaskOptions | undefined;
  profile: string;
  original?: TaskConfiguration | undefined;
  seed?: TaskSeed | undefined;
  nextTime?: string | undefined;
  busy: boolean;
  review(configuration: TaskConfiguration, generation: number): void;
  consent(): void;
  monitoringEditor?: { client: AgentContextApiClient; ws: string; current(): boolean; origin?: { agentProfileId: string; generation: number } | undefined } | undefined;
}) {
  const choices = options?.choices.filter(choice => choice.agentProfileId === profile) ?? [];
  const [scope, setScope] = useState<string | undefined>(original ? choiceKey(original.trigger) : seed?.monitoring ? "" : undefined);
  const [procedure, setProcedure] = useState(original?.instructions ?? seed?.procedure ?? "");
  const [question, setQuestion] = useState(original?.trigger.investigation.question ?? seed?.question);
  const [name, setName] = useState(original?.name ?? seed?.name);
  const schedule = original?.trigger.schedule ?? seed?.schedule;
  const [kind, setKind] = useState<string>(nextTime ? "calendar" : schedule?.kind ?? "");
  const [zone, setZone] = useState(schedule?.kind === "calendar" ? schedule.timeZone : "");
  const [time, setTime] = useState(nextTime ?? (schedule?.kind === "calendar" ? schedule.localTime : ""));
  const [weekday, setWeekday] = useState(schedule?.kind === "calendar" ? String(schedule.weekday ?? "") : "");
  const [minutes, setMinutes] = useState(schedule?.kind === "interval" ? String(schedule.minutes) : "");
  const [once, setOnce] = useState(schedule?.kind === "once" ? schedule.at : "");
  const [budgets, setBudgets] = useState(() => Object.fromEntries(budgetFields.map(([key]) => [key, String((original?.requestedBudgets ?? defaults)[key] ?? "")])));
  const [error, setError] = useState("");
  const choice = scope === undefined ? suggestedChoice(choices, procedure) : choices.find(row => choiceKey(row) === scope);
  const proposedName = name ?? (choice ? `${choice.resource.split(":").at(-1)} Lambda investigation` : "");
  const proposedQuestion = question ?? (choice ? lambdaTaskQuestion(procedure, choice.resource) : "");
  const suggested = seed?.monitoring;
  const [editedCondition, setCondition] = useState<TaskConfiguration["condition"]>(original?.condition ?? (suggested?.metric
    ? { kind: "threshold", metric: suggested.metric, unit: suggested.metric === "lambda.errorRate" ? "ratio" : "ms",
      operator: suggested.operator ?? "gt", value: suggested.value ?? NaN } : { kind: "unconditional" }));
  const [editedPolicy, setPolicy] = useState<TaskConfiguration["notificationPolicy"]>(original?.notificationPolicy ?? (suggested ? { kind: suggested.policy, destination: { kind: "collection" } } : { kind: "none" }));
  const [editedStop, setStop] = useState<TaskConfiguration["stopRule"]>(original?.stopRule ?? { kind: suggested?.stop ?? "schedule" });
  const [creatingDestination, setCreatingDestination] = useState(false);
  const [destinationChosen, setDestinationChosen] = useState(!!original && original.notificationPolicy.kind !== "none");
  const condition = monitoringEditor ? editedCondition : original?.condition ?? { kind: "unconditional" };
  const notificationPolicy = monitoringEditor ? editedPolicy : original?.notificationPolicy ?? { kind: "none" };
  const stopRule = monitoringEditor ? editedStop : original?.stopRule ?? { kind: "schedule" };
  const monitoring = condition.kind !== "unconditional" || notificationPolicy.kind !== "none";
  const scheduleKinds = taskScheduleKinds(condition, notificationPolicy, stopRule);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creatingDestination) return;
    if (!options || !choice) { setError("Select a Lambda resource and region with current background consent."); return; }
    if (monitoringEditor && notificationPolicy.kind !== "none" && !destinationChosen) {
      setError("Select the notification collection or explicitly create a private conversation."); return;
    }
    const schedule = TriggerScheduleDto.safeParse(kind === "interval" ? { kind, minutes: Number(minutes) } :
      kind === "calendar" ? { kind, timeZone: zone.trim(), localTime: time, ...(weekday && { weekday: weekday === "weekdays" ? weekday : Number(weekday) }) } :
      kind === "once" ? { kind, at: once.trim() } : { kind });
    if (!schedule.success) { setError("Enter a supported schedule. Calendar schedules need a time and an IANA timezone. One-time schedules need a UTC timestamp ending in Z."); return; }
    const { agentProfileId, agentProfileVersionId, selectionRevision, consentIds } = choice;
    const config = AgentTaskConfigurationDto.safeParse({ name: proposedName, instructions: procedure,
      trigger: { agentProfileId, agentProfileVersionId, selectionRevision, consentIds, schedule: schedule.data, investigation: { question: proposedQuestion } },
      condition, notificationPolicy, stopRule,
      requestedBudgets: Object.fromEntries(Object.entries(budgets).filter(([, value]) => value !== "").map(([key, value]) => [key, Number(value)])) });
    if (!config.success) {
      const field = config.error.issues[0]?.path[0];
      setError(field === "requestedBudgets" ? "Enter whole-number budgets within the supported limits." :
        field === "condition" ? "Check the thresholds and the size of the condition." :
        field === "notificationPolicy" ? "Check the destination, cooldown and quiet hours. Quiet hours require an IANA timezone and distinct start and end times." :
        "Review the name, investigation question and procedure. Use plain text within the field limits.");
      return;
    }
    setError("");
    review(config.data, options.generation);
  }

  return <form className="stack" onSubmit={submit} aria-label="Task configuration">
    <fieldset disabled={busy} className="stack">
      <legend>Configuration</legend>
      <label>Lambda resource and region
        <select value={choice ? choiceKey(choice) : ""} onChange={event => setScope(event.target.value)}>
          <option value="">Choose a consent-scoped resource</option>
          {choices.map(row => <option key={choiceKey(row)} value={choiceKey(row)}>{row.resource.split(":").at(-1)} · {row.region} · {row.name} ({row.agentProfileVersionId})</option>)}
        </select>
      </label>
      {options && choices.length === 0 && <div><p role="status">This agent has no eligible Lambda resource with current background consent. Ask the connector owner to review access and grant consent for the current agent version and skill selection.</p>
        <button type="button" className="secondary" onClick={consent}>Open AWS connectors</button></div>}
      <label>Task name<input required maxLength={160} value={proposedName} onChange={event => setName(event.target.value)} /></label>
      <label>Investigation question<textarea required maxLength={1200} rows={2} value={proposedQuestion} onChange={event => setQuestion(event.target.value)} /></label>
      <label>Investigation procedure<textarea required maxLength={2400} rows={3} value={procedure} onChange={event => setProcedure(event.target.value)} /></label>
      <label>Schedule<select value={kind} required onChange={event => setKind(event.target.value)}>
        <option value="">Choose a schedule</option><option value="interval">Interval</option><option value="calendar">Calendar</option>
        {scheduleKinds.includes("once") && <option value="once">One time</option>}
        {scheduleKinds.includes("webhook") && <option value="webhook">Authenticated demo webhook</option>}
      </select></label>
      {kind === "interval" && <label>Interval<select value={minutes} required onChange={event => setMinutes(event.target.value)}>
        <option value="">Choose a frequency</option><option value="15">Every 15 minutes</option><option value="60">Every hour</option>
      </select></label>}
      {kind === "calendar" && <>
        <label>Repeat<select value={weekday} onChange={event => setWeekday(event.target.value)}>
          <option value="">Daily</option><option value="weekdays">Weekdays</option>
          {weekdays.map((day, index) => <option key={day} value={index}>{day}</option>)}
        </select></label>
        <label>Local time<input type="time" required value={time} onChange={event => setTime(event.target.value)} /></label>
        <label>IANA timezone<input required maxLength={80} placeholder="Africa/Johannesburg" value={zone} onChange={event => setZone(event.target.value)} /></label>
      </>}
      {kind === "once" && <label>Run once at (UTC)<input required placeholder="2026-12-03T06:00:00Z" value={once} onChange={event => setOnce(event.target.value)} /></label>}
      {monitoringEditor ? <TaskMonitoringEditor {...monitoringEditor} schedule={kind} condition={condition} policy={notificationPolicy} stop={stopRule}
        destinationChosen={destinationChosen} setDestinationChosen={setDestinationChosen}
        setCondition={setCondition} setPolicy={setPolicy} setStop={setStop} setCreatingDestination={setCreatingDestination} /> :
        monitoring && <p>Monitoring, notification and stop settings are preserved. Review their values before publishing.</p>}
      <details><summary>Requested execution budgets</summary>
        {budgetFields.map(([key, label], index) => <label key={key}>{label}
          <input type="number" step={1} min={key === "maxRetries" ? 0 : 1} required={index < 4} value={budgets[key] ?? ""}
            onChange={event => setBudgets({ ...budgets, [key]: event.target.value })} />
        </label>)}
      </details>
    </fieldset>
    {error && <p role="alert">{error}</p>}
    <button type="submit" disabled={busy || creatingDestination || !choice}>{busy ? "Reviewing…" : "Review task configuration"}</button>
  </form>;
}

export function TaskConfigurationDetails({ configuration, composition, scope, effectiveBudgets, privateSkill, question, procedure, nextRunAt, mode, agentName, monitoring }: {
  configuration: TaskConfiguration;
  composition: Review["composition"];
  scope: Review["scope"];
  effectiveBudgets: Budgets;
  privateSkill: Review["privateSkill"];
  question: string;
  procedure: string;
  nextRunAt: string | null;
  mode: "mock" | "simulated" | "durable";
  agentName: string;
  monitoring?: Review["monitoring"];
}) {
  const budgets = (value: Budgets) => budgetFields.flatMap(([key, label]) => value[key] === undefined ? [] : [`${label} ${value[key]}`]).join(" · ");
  const policy = configuration.notificationPolicy;
  return <dl className="task-details">
    <dt>Agent</dt><dd>{agentName} · v{composition.agentProfileVersion} · {composition.agentProfileVersionId}</dd>
    <dt>Schedule</dt><dd>{scheduleLabel(configuration.trigger.schedule)}</dd>
    <dt>Next run (UTC)</dt><dd>{nextRunAt ?? "No scheduled occurrence"}</dd>
    <dt>Resource</dt><dd>{scope.resource} · {scope.region}</dd>
    <dt>Connector</dt><dd>{scope.connectorId}</dd>
    <dt>Selected private skill</dt><dd>{privateSkill ? `${privateSkill.id} v${privateSkill.version}` : "None"}</dd>
    <dt>Investigation question</dt><dd>{question}</dd>
    <dt>Investigation procedure</dt><dd>{procedure}</dd>
    <dt>Condition</dt><dd>{taskConditionLabel(configuration.condition)}</dd>
    {monitoring && <><dt>Reviewed monitoring metrics</dt><dd>{monitoring.metrics.map(metric => taskMetricLabels[metric]).join(" · ") || "None"}</dd></>}
    <dt>Notification policy</dt><dd>{taskNotificationLabel(policy)}</dd>
    {policy.kind === "on_match" && <><dt>Cooldown</dt><dd>{policy.cooldownMinutes} minutes</dd></>}
    {policy.kind !== "none" && policy.destination.kind === "conversation" && <><dt>Notification conversation ID</dt><dd>{policy.destination.conversationId}</dd></>}
    {policy.kind !== "none" && policy.quietHours && <><dt>Quiet hours</dt>
      <dd>{policy.quietHours.start}–{policy.quietHours.end} · {policy.quietHours.timeZone}</dd></>}
    <dt>Stop rule</dt><dd>{configuration.stopRule.kind === "after_match" ? "After the first match that commits a notification intent" : "Continue according to schedule"}</dd>
    {mode !== "durable" && <><dt>Background consent</dt><dd>Verified for this version and scope</dd></>}
    <dt>Execution mode</dt><dd>{mode === "durable" ? "Protected background execution" :
      mode === "mock" ? "Browser replay · No collected provider evidence" : "Simulated graph · Scripted providers"}</dd>
    <dt>Requested budgets</dt><dd>{budgets(configuration.requestedBudgets)}</dd>
    <dt>Effective budgets</dt><dd>{budgets(effectiveBudgets)}</dd>
    <dt>Pinned composition</dt><dd><details><summary>Graph, model, skills and tools</summary>
      <p>{composition.archetype.id} v{composition.archetype.version} · {composition.graph.id} v{composition.graph.version} · {composition.modelConfiguration.modelId}</p>
      <p>Skills {composition.skills.map(skill => `${skill.id} v${skill.version}`).join(" · ") || "None"}</p>
      <p>Tools {composition.tools.map(({ tool }) => `${tool.id} v${tool.version}`).join(" · ") || "None"}</p>
    </details></dd>
  </dl>;
}
