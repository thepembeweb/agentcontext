import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AgentContextApiError, type AgentContextApiClient } from "@agentcontext/api-client";
import { useCurrentRead } from "./current-connector-read";
import { taskConditionLabel, TaskConfigurationDetails, TaskConfigurationForm, taskNotificationLabel, type TaskOptions } from "./task-configuration";
import type { TaskConfiguration } from "./task-intent";
import { replacementCandidate, replacementPublication, sameReplacementBase, taskPreconditions, type ReplacementReview, type Task } from "./task-replacement";
import { sameTaskReview, taskReviewChoice } from "./task-review";
import { taskHref } from "./task-links";
import { taskMetricLabels } from "./task-monitoring-editor";
import { scheduleLabel, useCommand } from "./triggers";
import { Dialog } from "./ui";

export type TaskReference = { operationId: string; generation: number; taskId: string };
type Base = { client: AgentContextApiClient; ws: string; mode: "mock" | "simulated"; agentName: string; openRun(id: string): void };
type ReplacementReads = { readTask(): Task | null | undefined; readOptions(): TaskOptions | undefined };
const labels = { pause: "Pause", resume: "Resume", cancel: "Cancel task", "run-now": "Run now" } as const;
const changedReview = "Task changed. Review the current revision before publishing a replacement.";

export function TaskRunHistory({ client, ws, taskId, openRun, generation, selected, linkRuns }: Pick<Base, "client" | "ws" | "openRun"> & {
  taskId: string; generation: number; selected?: string | undefined; linkRuns?: boolean | undefined;
}) {
  const runs = useCurrentRead(["task-runs", ws, taskId, String(generation)], true, async signal =>
    (await client.listTaskRuns(ws, taskId, signal)).filter(run => run.generation === generation));
  const visible = runs.data?.filter(run => !selected || run.id === selected).slice().reverse();
  return <section className="stack" aria-label="Task run history">
    <h4>Run history</h4>
    {!visible ? <p role="status">{runs.isPending ? "Loading task runs…" : "Run history is unavailable."}</p> :
      visible.length === 0 ? <p>{selected ? "Task run unavailable." : "No visible runs."}</p> : visible.map(run => {
        const evaluation = run.conditionEvaluation;
        return <details className="card" key={run.id} open={selected === run.id ? true : undefined}>
          <summary>{run.source} · {run.status} · {run.dueAt}{run.conditionVerdict && ` · Condition ${run.conditionVerdict}`}</summary>
          <dl className="task-details">
            <dt>Occurrence</dt><dd>{run.occurrenceId}</dd>
            <dt>Task version</dt><dd>{run.taskVersionId}</dd>
            <dt>Started (UTC)</dt><dd>{run.startedAt ?? "—"}</dd>
            <dt>Completed (UTC)</dt><dd>{run.completedAt ?? "—"}</dd>
            <dt>Execution status</dt><dd>{run.status}{run.reason ? ` · ${run.reason.replaceAll("_", " ").toLowerCase()}` : ""}</dd>
            {evaluation ? <>
              <dt>Condition verdict</dt><dd>{evaluation.verdict} · {evaluation.reason.replaceAll("_", " ").toLowerCase()}</dd>
              <dt>Evaluated (UTC)</dt><dd>{evaluation.evaluatedAt}</dd>
              <dt>Transition</dt><dd>{evaluation.transition.replaceAll("_", " ")}{evaluation.episodeId && ` · ${evaluation.episodeId}`}</dd>
              {evaluation.predicates.length > 0 && <><dt>Observed predicates</dt><dd><ul className="clean-list">
                {evaluation.predicates.map((predicate, index) => <li key={index}>
                  {taskMetricLabels[predicate.metric]} · {predicate.observed === null ? "Unavailable" :
                    `${predicate.observed} ${predicate.metric === "lambda.errorRate" ? "ratio" : "ms"}`} · {predicate.verdict}
                </li>)}
              </ul></dd></>}
              {evaluation.evidence.length > 0 && <><dt>Evidence references</dt><dd><ul className="clean-list">
                {evaluation.evidence.map((evidence, index) => <li key={index}>
                  {evidence.source === "browser-replay" ? "Browser replay" : "Simulated tool evidence"} · {evidence.ref} · {evidence.observedAt}
                </li>)}
              </ul></dd></>}
              {evaluation.notificationId && <><dt>Notification</dt><dd><a href={taskHref({
                kind: "notification", ws, generation, id: evaluation.notificationId
              })}>Inspect notification and delivery</a></dd></>}
            </> : <><dt>Condition evaluation</dt><dd>No evaluation available</dd></>}
          </dl>
          <div className="actions">
            {run.executionId && <button className="quiet" type="button" onClick={() => openRun(run.executionId!)}>Inspect execution</button>}
            {linkRuns && !selected && <a href={taskHref({ kind: "task", ws, id: taskId, generation, run: run.id })}>Open task run</a>}
          </div>
        </details>;
      })}
  </section>;
}

function ReplacementEditor({ client, ws, task, version, mode, options, optionsCurrent, readTask, readOptions, agentName, nextTime,
  current, refreshed, consent, notice, management }:
  Pick<Base, "client" | "ws" | "mode" | "agentName"> & ReplacementReads & { task: Task; version: NonNullable<Task["version"]>;
    options: TaskOptions | undefined; nextTime?: string | undefined; current(): boolean; refreshed(): void; consent(): void;
    optionsCurrent(): boolean; notice(message?: { text: string; error: boolean }): void; management?: boolean | undefined }) {
  const active = useRef<AbortController | null>(null);
  const latest = useRef({ ws, readTask, readOptions });
  const accepted = useRef<ReplacementReview | undefined>(undefined);
  const [review, setReview] = useState<ReplacementReview>();
  const [edited, setEdited] = useState<TaskConfiguration>();
  const [busy, setBusy] = useState(false);
  const [monitoringEdit, setMonitoringEdit] = useState(false);
  useLayoutEffect(() => () => active.current?.abort(), []);
  useLayoutEffect(() => { latest.current = { ws, readTask, readOptions }; });
  useEffect(() => {
    if (review && !busy && options && !replacementPublication(review, task, options)) invalidate(review, changedReview);
  }, [review, busy, task, options]);

  function accept(value?: ReplacementReview) {
    accepted.current = value;
    setReview(value);
  }

  function invalidate(value: ReplacementReview, text?: string) {
    if (accepted.current !== value) return;
    setEdited(value.body.configuration);
    accept();
    if (text) notice({ text, error: true });
  }

  function currentPublication(value: ReplacementReview) {
    const context = latest.current;
    const freshTask = context.readTask();
    if (!freshTask || value.workspaceId !== context.ws) return undefined;
    return replacementPublication(value, freshTask, context.readOptions());
  }

  async function perform(operation: (signal: AbortSignal) => Promise<void>, onError: (error: unknown) => void) {
    const controller = new AbortController(); active.current = controller;
    setBusy(true); notice();
    const signal = controller.signal;
    try { await operation(signal); }
    catch (error) { if (!signal.aborted) onError(error); }
    finally { if (!signal.aborted) { active.current = null; setBusy(false); } }
  }

  async function reviewReplacement(configuration: TaskConfiguration, generation: number) {
    if (active.current || accepted.current) return;
    const candidate = replacementCandidate(task, configuration, monitoringEdit);
    const request = { generation, configuration: candidate.body.configuration };
    const context = latest.current;
    const freshTask = context.readTask();
    const renderedChoice = taskReviewChoice(options, request);
    const freshChoice = taskReviewChoice(context.readOptions(), request);
    if (generation !== candidate.body.generation || candidate.workspaceId !== context.ws ||
        !freshTask || !sameReplacementBase(candidate, freshTask) || !renderedChoice || !freshChoice ||
        freshChoice.connectorId !== renderedChoice.connectorId || freshChoice.resource !== renderedChoice.resource ||
        freshChoice.region !== renderedChoice.region) {
      notice({ error: true, text: "Task or access changed. Check the current task and review the replacement again." });
      return;
    }
    await perform(async signal => {
      const receipt = await client.reviewTask(candidate.workspaceId, request, signal);
      if (signal.aborted) return;
      const next = { ...candidate, receipt };
      if (currentPublication(next)) accept(next);
      else notice({ error: true, text: "Replacement review does not match the current task or configuration. Review it again." });
    }, error => notice({ error: true, text: error instanceof AgentContextApiError ? error.details.message : "Review could not be completed. Try again." }));
  }

  async function publishReviewedReplacement() {
    if (active.current || !review || accepted.current !== review) return;
    const body = currentPublication(review);
    if (!body) { invalidate(review, changedReview); refreshed(); return; }
    await perform(async signal => {
      const fresh = await client.reviewTask(review.workspaceId, { generation: body.generation, configuration: body.configuration }, signal);
      if (signal.aborted || accepted.current !== review) return;
      const checkedBody = currentPublication(review);
      if (!checkedBody || !sameTaskReview(review.receipt, fresh)) {
        invalidate(review, changedReview); refreshed(); return;
      }
      await client.versionTask(review.workspaceId, review.taskId, checkedBody, signal);
      if (!signal.aborted) {
        accept();
        notice({ error: false, text: "Replacement version published. Resume explicitly when the task is ready to run." });
        refreshed();
      }
    }, error => {
      const text = error instanceof AgentContextApiError ? (error.details.code === "CONFLICT" ? changedReview : error.details.message) :
        "Publication was interrupted. Refresh the task and review its current version before making another change.";
      invalidate(review, text); refreshed();
    });
  }

  const mayEdit = task.actions.includes("version");
  return <section className="stack" aria-label="Replacement version">
    <h4>Replacement version</h4>
    {task.status === "active" && <p>Pause this task before publishing a replacement. Resume explicitly when it is ready to run.</p>}
    {mayEdit && (review ? <>
      <TaskConfigurationDetails {...review.receipt} configuration={review.body.configuration} mode={task.background ? "durable" : mode} agentName={agentName}
        question={review.receipt.executionInput.investigation.question} procedure={review.receipt.executionInput.investigation.taskInstructions} />
      <div className="actions">
        <button disabled={busy || !options} onClick={event => { if (event.nativeEvent.isTrusted) void publishReviewedReplacement(); }}>
          {busy ? "Publishing…" : "Publish replacement version"}
        </button>
        <button className="secondary" disabled={busy} onClick={() => { if (!active.current) invalidate(review); }}>Edit replacement</button>
      </div>
    </> : <>
      {management && <label className="check-row"><input type="checkbox" checked={monitoringEdit} disabled={busy}
        onChange={event => { setMonitoringEdit(event.target.checked); if (!event.target.checked && edited) setEdited({
          ...edited, condition: version.configuration.condition, notificationPolicy: version.configuration.notificationPolicy, stopRule: version.configuration.stopRule
        }); }} /> Edit condition, notification and stop rule</label>}
      <TaskConfigurationForm key={task.revision} busy={busy} original={edited ?? version.configuration} nextTime={edited ? undefined : nextTime}
        profile={version.configuration.trigger.agentProfileId} options={options?.generation === task.generation ? options : undefined} consent={consent}
        monitoringEditor={monitoringEdit ? { client, ws, current: () => current() && optionsCurrent() } : undefined}
        review={(configuration, generation) => { void reviewReplacement(configuration, generation); }} />
    </>)}
  </section>;
}

export function CommittedTaskCard({ reference, handoff, suggestedTime, options, optionsCurrent, readOptions, consent, closeHandoff, ...props }:
  Base & Pick<ReplacementReads, "readOptions"> & {
  reference: TaskReference;
  options: TaskOptions | undefined;
  optionsCurrent(): boolean;
  handoff?: { localTime: string | undefined } | undefined;
  suggestedTime?: string | undefined;
  consent(): void;
  closeHandoff(): void;
}) {
  const { client, ws } = props;
  const checked = useCurrentRead(["conversation-task", ws, reference.operationId], true, async signal => {
    const receipt = await client.recoverTaskCreation(ws, reference.operationId, signal);
    if (receipt?.task.id !== reference.taskId || receipt.task.generation !== reference.generation) return null;
    return client.getTask(ws, reference.taskId, signal);
  });
  if (!checked.data?.version) return <article className="card"><p role="status">{checked.isPending ? "Checking task access…" : "Task unavailable."}</p></article>;
  return <TaskPanel {...props} task={checked.data} version={checked.data.version} current={checked.isCurrent} refresh={() => { void checked.refetch(); }}
    handoff={handoff} suggestedTime={suggestedTime} options={options} optionsCurrent={optionsCurrent} readTask={checked.readLatest}
    readOptions={readOptions} consent={consent} closeHandoff={closeHandoff} />;
}

export function TaskPanel({ task, version, current, refresh, handoff, suggestedTime, options, optionsCurrent, readTask, readOptions,
  consent, closeHandoff, management, ...props }: Base & ReplacementReads & {
  task: Task; version: NonNullable<Task["version"]>; current(): boolean; refresh(): void;
  options: TaskOptions | undefined; optionsCurrent(): boolean; consent(): void;
  handoff?: { localTime: string | undefined } | undefined; suggestedTime?: string | undefined; closeHandoff?(): void;
  management?: { selectedRun?: string | undefined } | undefined;
}) {
  const { client, ws, mode, agentName } = props;
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState(false);
  const [cancel, setCancel] = useState(false);
  const [editNotice, setEditNotice] = useState<{ text: string; error: boolean }>();
  const manual = useRef<{ version: string; operationId: string } | undefined>(undefined);
  const command = useCommand(refresh, "Task action was interrupted or unavailable. Check the current task state before trying again.");

  function change(action: keyof typeof labels) {
    if (!current() || !task.actions.includes(action)) return;
    if (action === "run-now") {
      if (manual.current?.version !== task.currentVersionId) manual.current = { version: task.currentVersionId, operationId: crypto.randomUUID() };
      const { operationId } = manual.current;
      void command.submit(async signal => {
        await client.runTaskNow(ws, task.id, { ...taskPreconditions(task), operationId }, signal);
        manual.current = undefined;
      });
    } else {
      setEditNotice(undefined);
      void command.submit(signal => client.changeTaskLifecycle(ws, task.id, { ...taskPreconditions(task), action }, signal));
    }
  }

  const actions = <div className="actions">
    {task.actions.filter(action => action !== "version").map(action => <button key={action} className="secondary" type="button" disabled={command.busy}
      onClick={() => action === "cancel" ? setCancel(true) : change(action)}>{action === "resume" && task.status === "draft" ? "Activate draft" : labels[action]}</button>)}
    {command.error && <p role="alert">{command.error}</p>}
  </div>;
  function closeEditor() { setOpen(false); setEditNotice(undefined); closeHandoff?.(); }
  const configuration = <TaskConfigurationDetails {...version} nextRunAt={task.nextRunAt} mode={task.background ? "durable" : mode} agentName={agentName}
    question={version.configuration.trigger.investigation.question} procedure={version.configuration.instructions} />;
  const policy = version.configuration.notificationPolicy;
  const destination = policy.kind === "none" ? undefined : policy.destination;
  const historyPanel = <TaskRunHistory {...props} taskId={task.id} generation={task.generation} selected={management?.selectedRun} linkRuns={!!management} />;

  return <article className="card stack" aria-label="Committed agent task">
    <h3>{version.configuration.name}</h3>
    <p role="status">{task.status} · Version {version.ordinal} · {agentName} v{version.composition.agentProfileVersion}</p>
    <p>{scheduleLabel(version.configuration.trigger.schedule)} · {version.scope.resource.split(":").at(-1)} · {version.scope.region}</p>
    <p>Next run {task.nextRunAt ?? "none"} · Last run {task.lastRunAt ?? "none"}</p>
    <p>{task.background ? "Background execution" : mode === "mock" ? "Browser replay" : "Simulated graph"} · {taskNotificationLabel(version.configuration.notificationPolicy)}</p>
    {version.configuration.condition.kind !== "unconditional" && <p>{taskConditionLabel(version.configuration.condition)}</p>}
    {task.reason && <p role="status">{task.reason.replaceAll("_", " ").toLowerCase()}</p>}
    <div className="actions">
      {(task.actions.includes("version") || !task.background && (!management || task.status === "active")) && <button type="button" onClick={() => setOpen(true)}>Open task editor</button>}
      {!management && <button type="button" className="secondary" aria-expanded={history} onClick={() => setHistory(value => !value)}>{history ? "Hide run history" : "View run history"}</button>}
      {!open && !handoff && actions}
      {!management && <a href={taskHref({ kind: "task", ws, generation: task.generation, id: task.id })}>Manage task</a>}
      {management && <a href={taskHref({ kind: "inbox", ws, task: task.id })}>Task notifications</a>}
      {destination?.kind === "conversation" && <a href={taskHref({ kind: "conversation", ws, id: destination.conversationId })}>
        Open private notification conversation
      </a>}
    </div>
    {management && <>
      {editNotice && !open && <p role={editNotice.error ? "alert" : "status"}>{editNotice.text}</p>}
      {!management.selectedRun && <details><summary>Current version configuration</summary>{configuration}</details>}
    </>}
    {(history || management) && historyPanel}
    {(open || handoff) && <Dialog title="Task editor" onClose={closeEditor}>
      <div className="stack">
        <h4>{version.configuration.name}</h4>
        <p>{task.id} · {task.status} · Version {version.ordinal} · Revision {task.revision}</p>
        <details><summary>Current version configuration</summary>{configuration}</details>
        {actions}
        {editNotice && <p role={editNotice.error ? "alert" : "status"}>{editNotice.text}</p>}
        <ReplacementEditor key={task.currentVersionId} {...props} task={task} version={version} options={options} optionsCurrent={optionsCurrent} nextTime={handoff?.localTime ?? suggestedTime}
          current={current} readTask={readTask} readOptions={readOptions} refreshed={refresh} consent={consent} notice={setEditNotice} management={!!management} />
        {!management && historyPanel}
      </div>
    </Dialog>}
    {cancel && <Dialog title="Cancel agent task" onClose={() => setCancel(false)}>
      <p>Cancel {version.configuration.name} and stop future runs?</p>
      <button type="button" onClick={() => { setCancel(false); change("cancel"); }}>Confirm cancellation</button>
    </Dialog>}
  </article>;
}
