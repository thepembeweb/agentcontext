import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AgentContextApiError, type AgentContextApiClient } from "@agentcontext/api-client";
import { useCurrentRead } from "./current-connector-read";
import { taskConditionLabel, TaskConfigurationDetails, TaskConfigurationForm, taskNotificationLabel, type TaskOptions } from "./task-configuration";
import type { TaskConfiguration } from "./task-intent";
import { replacementCandidate, replacementPublication, taskPreconditions, type ReplacementReview, type Task } from "./task-replacement";
import { sameTaskReview, taskReviewChoice } from "./task-review";
import { scheduleLabel, useCommand } from "./triggers";
import { Dialog } from "./ui";

export type TaskReference = { operationId: string; generation: number; taskId: string };
type Base = { client: AgentContextApiClient; ws: string; mode: "mock" | "simulated"; agentName: string; openRun(id: string): void };
const labels = { pause: "Pause", resume: "Resume", cancel: "Cancel task", "run-now": "Run now" } as const;
const changedReview = "Task changed. Review the current revision before publishing a replacement.";

function TaskRunHistory({ client, ws, taskId, openRun }: Pick<Base, "client" | "ws" | "openRun"> & { taskId: string }) {
  const runs = useCurrentRead(["conversation-task-runs", ws, taskId], true, signal => client.listTaskRuns(ws, taskId, signal));
  return <section className="stack" aria-label="Task run history">
    <h4>Run history</h4>
    {!runs.data ? <p role="status">{runs.isPending ? "Loading task runs…" : "Run history is unavailable."}</p> :
      runs.data.length === 0 ? <p>No visible runs.</p> : <ul className="clean-list">
        {runs.data.slice().reverse().map(run => <li key={run.id}>
          <span>{run.source} · {run.status} · {run.dueAt} · {run.taskVersionId}{run.conditionVerdict && ` · Condition ${run.conditionVerdict}`}</span>{" "}
          {run.executionId && <button className="quiet" type="button" onClick={() => openRun(run.executionId!)}>Inspect execution</button>}
        </li>)}
      </ul>}
  </section>;
}

function ReplacementEditor({ client, ws, task, version, mode, options, optionsCurrent, agentName, nextTime, current, refreshed, consent, notice }:
  Pick<Base, "client" | "ws" | "mode" | "agentName"> & { task: Task; version: NonNullable<Task["version"]>;
    options: TaskOptions | undefined; nextTime?: string | undefined; current(): boolean; refreshed(): void; consent(): void;
    optionsCurrent(): boolean; notice(message?: { text: string; error: boolean }): void }) {
  const active = useRef<AbortController | null>(null);
  const latest = useRef({ task, options, optionsCurrent, current });
  const accepted = useRef<ReplacementReview | undefined>(undefined);
  const [review, setReview] = useState<ReplacementReview>();
  const [edited, setEdited] = useState<TaskConfiguration>();
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => () => active.current?.abort(), []);
  useLayoutEffect(() => { latest.current = { task, options, optionsCurrent, current }; });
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
    if (!context.current() || !context.optionsCurrent() || value.workspaceId !== ws) return undefined;
    return replacementPublication(value, context.task, context.options);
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
    if (active.current || accepted.current || generation !== task.generation || !current() || !optionsCurrent() ||
        !task.actions.includes("version")) return;
    const candidate = replacementCandidate(task, configuration);
    const request = { generation, configuration: candidate.body.configuration };
    if (!taskReviewChoice(options, request)) return;
    await perform(async signal => {
      const receipt = await client.reviewTask(ws, request, signal);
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
      if (!currentPublication(review) || !sameTaskReview(review.receipt, fresh)) {
        invalidate(review, changedReview); refreshed(); return;
      }
      await client.versionTask(review.workspaceId, review.taskId, body, signal);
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
      <TaskConfigurationDetails {...review.receipt} configuration={review.body.configuration} mode={mode} agentName={agentName}
        question={review.receipt.executionInput.investigation.question} procedure={review.receipt.executionInput.investigation.taskInstructions} />
      <div className="actions">
        <button disabled={busy || !options} onClick={event => { if (event.nativeEvent.isTrusted) void publishReviewedReplacement(); }}>
          {busy ? "Publishing…" : "Publish replacement version"}
        </button>
        <button className="secondary" disabled={busy} onClick={() => { if (!active.current) invalidate(review); }}>Edit replacement</button>
      </div>
    </> : <TaskConfigurationForm key={task.revision} busy={busy} original={edited ?? version.configuration} nextTime={edited ? undefined : nextTime}
      profile={version.configuration.trigger.agentProfileId} options={options?.generation === task.generation ? options : undefined} consent={consent}
      review={(configuration, generation) => { void reviewReplacement(configuration, generation); }} />)}
  </section>;
}

export function CommittedTaskCard({ reference, handoff, suggestedTime, options, optionsCurrent, consent, closeHandoff, ...props }: Base & {
  reference: TaskReference;
  options: TaskOptions | undefined;
  optionsCurrent(): boolean;
  handoff?: { localTime: string | undefined } | undefined;
  suggestedTime?: string | undefined;
  consent(): void;
  closeHandoff(): void;
}) {
  const { client, ws, mode, agentName } = props;
  const checked = useCurrentRead(["conversation-task", ws, reference.operationId], true, async signal => {
    const receipt = await client.recoverTaskCreation(ws, reference.operationId, signal);
    if (receipt?.task.id !== reference.taskId || receipt.task.generation !== reference.generation) return null;
    return client.getTask(ws, reference.taskId, signal);
  });
  const task = checked.data;
  const version = task?.version;
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState(false);
  const [cancel, setCancel] = useState(false);
  const [editNotice, setEditNotice] = useState<{ text: string; error: boolean }>();
  const manual = useRef<{ version: string; operationId: string } | undefined>(undefined);
  const refresh = () => { void checked.refetch(); };
  const command = useCommand(refresh, "Task action was interrupted or unavailable. Check the current task state before trying again.");

  function change(action: keyof typeof labels) {
    if (!task || !checked.isCurrent() || !task.actions.includes(action)) return;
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

  if (!task || !version) return <article className="card"><p role="status">{checked.isPending ? "Checking task access…" : "Task unavailable."}</p></article>;
  const actions = <div className="actions">
    {task.actions.filter(action => action !== "version").map(action => <button key={action} className="secondary" type="button" disabled={command.busy}
      onClick={() => action === "cancel" ? setCancel(true) : change(action)}>{action === "resume" && task.status === "draft" ? "Activate draft" : labels[action]}</button>)}
    {command.error && <p role="alert">{command.error}</p>}
  </div>;
  function closeEditor() { setOpen(false); setEditNotice(undefined); closeHandoff(); }

  return <article className="card stack" aria-label="Committed agent task">
    <h3>{version.configuration.name}</h3>
    <p role="status">{task.status} · Version {version.ordinal} · {agentName} v{version.composition.agentProfileVersion}</p>
    <p>{scheduleLabel(version.configuration.trigger.schedule)} · {version.scope.resource.split(":").at(-1)} · {version.scope.region}</p>
    <p>Next run {task.nextRunAt ?? "none"} · Last run {task.lastRunAt ?? "none"}</p>
    <p>{mode === "mock" ? "Browser replay" : "Simulated graph"} · {taskNotificationLabel(version.configuration.notificationPolicy)}</p>
    {version.configuration.condition.kind !== "unconditional" && <p>{taskConditionLabel(version.configuration.condition)}</p>}
    {task.reason && <p role="status">{task.reason.replaceAll("_", " ").toLowerCase()}</p>}
    <div className="actions">
      <button type="button" onClick={() => setOpen(true)}>Open task editor</button>
      <button type="button" className="secondary" aria-expanded={history} onClick={() => setHistory(value => !value)}>{history ? "Hide run history" : "View run history"}</button>
      {!open && !handoff && actions}
    </div>
    {history && <TaskRunHistory {...props} taskId={task.id} />}
    {(open || handoff) && <Dialog title="Task editor" onClose={closeEditor}>
      <div className="stack">
        <h4>{version.configuration.name}</h4>
        <p>{task.id} · {task.status} · Version {version.ordinal} · Revision {task.revision}</p>
        <details><summary>Current version configuration</summary>
          <TaskConfigurationDetails {...version} nextRunAt={task.nextRunAt} mode={mode} agentName={agentName}
            question={version.configuration.trigger.investigation.question} procedure={version.configuration.instructions} />
        </details>
        {actions}
        {editNotice && <p role={editNotice.error ? "alert" : "status"}>{editNotice.text}</p>}
        <ReplacementEditor key={task.currentVersionId} {...props} task={task} version={version} options={options} optionsCurrent={optionsCurrent} nextTime={handoff?.localTime ?? suggestedTime}
          current={checked.isCurrent} refreshed={refresh} consent={consent} notice={setEditNotice} />
        <TaskRunHistory {...props} taskId={task.id} />
      </div>
    </Dialog>}
    {cancel && <Dialog title="Cancel agent task" onClose={() => setCancel(false)}>
      <p>Cancel {version.configuration.name} and stop future runs?</p>
      <button type="button" onClick={() => { setCancel(false); change("cancel"); }}>Confirm cancellation</button>
    </Dialog>}
  </article>;
}
