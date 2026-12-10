import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AgentContextApiError, type AgentContextApiClient } from "@agentcontext/api-client";
import { AgentTaskConfigurationDto, TaskCreateDto, TriggerIdDto, TriggerScheduleDto } from "@agentcontext/contracts";
import { OriginatingNotifications } from "./task-notifications";
import { CommittedTaskCard, type TaskReference } from "./task-card";
import { useCurrentRead } from "./current-connector-read";
import { clarifySchedule, taskIntent, type TaskConfiguration } from "./task-intent";
import { TaskConfigurationDetails, TaskConfigurationForm, type TaskSeed } from "./task-configuration";
import { reviewedTaskOperation, taskConfirmationRequest, type CreationRequest, type ReviewedOperation } from "./task-confirmation";
import { matchesTaskReview, taskReviewChoice, type TaskReviewReceipt, type TaskReviewRequest } from "./task-review";

type Receipt = Awaited<ReturnType<AgentContextApiClient["createTask"]>>;
type Reviewed = { request: TaskReviewRequest; receipt: TaskReviewReceipt; operation: ReviewedOperation };
type Confirmation = Pick<CreationRequest, "operationId" | "generation"> & { activate?: boolean };
type Stored = { references: TaskReference[]; pending?: Confirmation | undefined;
  draft?: (TaskSeed & { generation: number; operation?: ReviewedOperation | undefined; configuration?: TaskConfiguration | undefined }) | undefined };
type Proposal = { kind: "draft"; seed: TaskSeed; configuration?: TaskConfiguration | undefined; version: number } |
  { kind: "reviewed"; review: Reviewed; version: number } |
  { kind: "confirming" | "unknown"; confirmation: Confirmation; request?: CreationRequest | undefined };

function generation(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value > 0; }
function confirmation(value: unknown): value is Confirmation {
  return typeof value === "object" && value !== null && "operationId" in value && TriggerIdDto.safeParse(value.operationId).success &&
    "generation" in value && generation(value.generation) && (!("activate" in value) || typeof value.activate === "boolean");
}
function reviewedOperation(value: unknown): value is ReviewedOperation {
  return typeof value === "object" && value !== null && "seed" in value &&
    typeof value.seed === "string" && /^[a-f0-9-]{36}$/u.test(value.seed) &&
    "generation" in value && generation(value.generation) &&
    "fingerprint" in value && typeof value.fingerprint === "string" && /^[0-9a-f]{64}$/u.test(value.fingerprint);
}
function read(key: string): Stored {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (!value || typeof value !== "object") return { references: [] };
    const references = "references" in value && Array.isArray(value.references)
      ? (value.references as unknown[]).filter((item): item is TaskReference => confirmation(item) &&
        "taskId" in item && TriggerIdDto.safeParse(item.taskId).success).slice(0, 16) : [];
    const pending = "pending" in value && confirmation(value.pending) ? value.pending : undefined;
    const draft = "draft" in value ? value.draft : undefined;
    if (!draft || typeof draft !== "object" || !("generation" in draft) || !generation(draft.generation)) return { references, pending };
    const procedure = AgentTaskConfigurationDto.shape.instructions.safeParse("procedure" in draft ? draft.procedure : undefined);
    const schedule = TriggerScheduleDto.safeParse("schedule" in draft ? draft.schedule : undefined);
    const name = AgentTaskConfigurationDto.shape.name.safeParse("name" in draft ? draft.name : undefined);
    const question = TaskCreateDto.shape.configuration.shape.trigger.shape.investigation.shape.question.safeParse("question" in draft ? draft.question : undefined);
    const configuration = AgentTaskConfigurationDto.safeParse("configuration" in draft ? draft.configuration : undefined);
    const operation = "operation" in draft && reviewedOperation(draft.operation) && draft.operation.generation === draft.generation ? draft.operation : undefined;
    const intent = procedure.success ? taskIntent(procedure.data, true) : undefined;
    const proposal = intent?.kind === "proposal" ? intent : undefined;
    return { references, pending, draft: { generation: draft.generation, procedure: procedure.success ? procedure.data : "",
      monitoring: proposal?.monitoring, schedule: schedule.success ? schedule.data : proposal?.schedule, name: name.success ? name.data : undefined, question: question.success ? question.data : undefined,
      configuration: configuration.success ? configuration.data : undefined, operation } };
  } catch { return { references: [] }; }
}

export function TaskConversation({ client, ws, storageKey, mode, durable, consent, ...surface }: {
  client: AgentContextApiClient;
  ws: string;
  storageKey: string;
  mode: "mock" | "simulated";
  durable?: boolean | undefined;
  consent(): void;
} & ({
  profile: string; agentName: string; investigator: boolean; canInvestigate: boolean;
  children(route: (message: string) => boolean): ReactNode;
  openRun(id: string): void;
} | { management: { committed(reference: TaskReference): void } })) {
  const management = "management" in surface ? surface.management : undefined;
  const chat = "children" in surface ? surface : undefined;
  const [stored, setStored] = useState(() => read(storageKey));
  const storedRef = useRef(stored);
  const [proposal, setProposal] = useState<Proposal | undefined>(() => stored.pending ? { kind: "unknown", confirmation: stored.pending } : undefined);
  const [restored, setRestored] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [selectedProfile, setProfile] = useState("");
  const profile = chat?.profile ?? selectedProfile;
  const [editTask, setEditTask] = useState<{ taskId: string; localTime: string | undefined }>();
  const [chooseTask, setChooseTask] = useState<{ localTime: string | undefined }>();
  const transaction = useRef<AbortController | null>(null);
  const draftGeneration = useRef(stored.draft?.generation);
  const card = useRef<HTMLElement>(null);
  const options = useCurrentRead(["conversation-task-options", ws, chat?.profile ?? "management"], !!management ||
    (!!chat?.investigator && (!!proposal || !!stored.draft || !!stored.references.length)),
    signal => client.getTaskOptions(ws, signal));
  const optionsGeneration = options.data?.generation;
  useLayoutEffect(() => () => transaction.current?.abort(), []);

  function save(next: Stored) {
    storedRef.current = next;
    setStored(next);
    try { sessionStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* Storage may be unavailable in this browser. */ }
  }

  useEffect(() => {
    if (restored || !optionsGeneration) return;
    setRestored(true);
    if (!proposal && stored.draft?.generation === optionsGeneration) {
      setProposal({ kind: "draft", seed: stored.draft, configuration: stored.draft.configuration, version: 1 });
      if (stored.draft.configuration) setProfile(stored.draft.configuration.trigger.agentProfileId);
      setMessage("Draft restored. Review its current configuration before confirming.");
    }
  }, [optionsGeneration, proposal, restored, stored.draft]);

  useEffect(() => {
    if (proposal?.kind !== "draft" || !optionsGeneration) return;
    draftGeneration.current ??= optionsGeneration;
    if (draftGeneration.current !== optionsGeneration) return;
    const original = storedRef.current;
    const verdict = AgentTaskConfigurationDto.shape.instructions.safeParse(proposal.seed.procedure);
    const next = { ...original, draft: { ...proposal.seed, procedure: verdict.success ? verdict.data : "", generation: optionsGeneration,
      configuration: proposal.configuration,
      operation: original.draft?.generation === optionsGeneration ? original.draft.operation : undefined } };
    storedRef.current = next;
    try { sessionStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* Storage may be unavailable in this browser. */ }
  }, [optionsGeneration, proposal, storageKey]);

  function draft(seed: TaskSeed, version: number, configuration?: TaskConfiguration) {
    setProposal({ kind: "draft", seed, configuration, version });
  }

  function route(text: string) {
    const intent = taskIntent(text, !!chat?.investigator);
    if (intent.kind === "unsupported") { setMessage(intent.message); return true; }
    if (intent.kind === "existing") {
      if (stored.references.length === 1) {
        setEditTask({ taskId: stored.references[0]!.taskId, localTime: intent.localTime });
        setMessage("");
      } else if (stored.references.length > 1) {
        setChooseTask({ localTime: intent.localTime });
        setMessage("Choose the task you meant using Open task editor on its card.");
      } else setMessage("There is no committed task reference in this agent conversation.");
      return true;
    }
    if (proposal?.kind === "draft" && !busy) {
      const schedule = clarifySchedule(text, proposal.seed.schedule);
      if (schedule && (!proposal.seed.schedule || intent.kind === "immediate" || (intent.kind === "proposal" && !intent.procedure))) {
        draft({ ...proposal.seed, schedule }, proposal.version + 1);
        setMessage("");
        return true;
      }
    }
    if (intent.kind === "immediate") return false;
    if (proposal) {
      setMessage("Finish or dismiss the current proposal before starting another task.");
      return true;
    }
    setRestored(true);
    draftGeneration.current = optionsGeneration;
    const instructions = AgentTaskConfigurationDto.shape.instructions.safeParse(intent.procedure);
    draft({ procedure: instructions.success ? instructions.data : "", schedule: intent.schedule, monitoring: intent.monitoring }, 1);
    setMessage(instructions.success ? "" : "Describe the investigation procedure in plain text.");
    requestAnimationFrame(() => card.current?.focus());
    return true;
  }

  async function review(configuration: TaskConfiguration, generation: number) {
    if (transaction.current || proposal?.kind !== "draft" || !options.isCurrent() || draftGeneration.current !== generation ||
        configuration.trigger.agentProfileId !== profile) return;
    const request = { generation, configuration };
    const choice = taskReviewChoice(options.data, request);
    if (!choice) return;
    const controller = new AbortController(); transaction.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
    setBusy(true); setMessage("");
    try {
      const receipt = await client.reviewTask(ws, request, signal);
      if (signal.aborted) return;
      if (!matchesTaskReview(request, receipt, choice, ws)) {
        setMessage("Review returned a different configuration. Check the selected profile and review again.");
        return;
      }
      const operation = await reviewedTaskOperation(request, storageKey, storedRef.current.draft?.operation);
      if (signal.aborted) return;
      setProposal({ kind: "reviewed", version: proposal.version, review: { request, receipt, operation } });
      save({ ...storedRef.current, draft: { name: configuration.name, question: configuration.trigger.investigation.question,
        procedure: configuration.instructions, schedule: configuration.trigger.schedule, generation, operation,
        configuration } });
      requestAnimationFrame(() => card.current?.focus());
    } catch (error) {
      if (!controller.signal.aborted) setMessage(error instanceof AgentContextApiError ? error.details.message : "Task review was interrupted. Try again.");
    } finally {
      if (!controller.signal.aborted) { transaction.current = null; setBusy(false); }
    }
  }

  function complete(confirmed: Confirmation, receipt: Receipt) {
    if (receipt.task.generation !== confirmed.generation || receipt.task.workspaceId !== ws) return false;
    const reference = { operationId: confirmed.operationId, generation: confirmed.generation, taskId: receipt.task.id };
    save({ references: management ? [] : [...storedRef.current.references.filter(item => item.operationId !== reference.operationId), reference].slice(-16) });
    setProposal(undefined); setMessage("");
    management?.committed(reference);
    return true;
  }

  function confirm(activate: boolean) {
    if (transaction.current || storedRef.current.pending || !reviewed || storedRef.current.draft?.operation !== reviewed.operation ||
        !stillEligible || !options.isCurrent()) return;
    void submitConfirmation(taskConfirmationRequest(reviewed.request, reviewed.operation, activate), false);
  }

  function retryConfirmation() {
    if (transaction.current || proposal?.kind !== "unknown" || !proposal.request || optionsGeneration !== proposal.confirmation.generation ||
        storedRef.current.pending?.operationId !== proposal.request.operationId) return;
    void submitConfirmation(proposal.request, true);
  }

  async function submitConfirmation(request: CreationRequest, retry: boolean) {
    const { generation, operationId, activate } = request;
    const confirmation = { generation, operationId, activate };
    const controller = new AbortController(); transaction.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
    save({ ...storedRef.current, draft: undefined, pending: confirmation });
    setProposal({ kind: "confirming", confirmation, request }); setMessage("");
    try {
      const receipt = await client.createTask(ws, request, signal);
      if (controller.signal.aborted || complete(confirmation, receipt)) return;
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!retry && error instanceof AgentContextApiError && ["CONFLICT", "INVALID_INPUT", "NOT_FOUND", "FORBIDDEN"].includes(error.details.code)) {
        // A protected receipt can be withheld after commit. Check the original key before rejecting the request.
        const receipt = await client.recoverTaskCreation(ws, operationId, signal).catch(() => undefined);
        if (controller.signal.aborted) return;
        if (receipt && complete(confirmation, receipt)) return;
        if (receipt === null) {
          save({ ...storedRef.current, pending: undefined });
          draft({ procedure: request.configuration.instructions, schedule: request.configuration.trigger.schedule }, 1, request.configuration);
          setMessage(`Confirmation was rejected. ${error.details.message} Review the current configuration before confirming again.`);
          return;
        }
      }
    } finally { if (!controller.signal.aborted) transaction.current = null; }
    if (!controller.signal.aborted) setProposal({ kind: "unknown", confirmation, request });
  }

  async function recover(confirmation: Confirmation) {
    if (transaction.current || proposal?.kind !== "unknown" || storedRef.current.pending?.operationId !== confirmation.operationId) return;
    const controller = new AbortController(); transaction.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
    setBusy(true); setMessage("");
    try {
      const receipt = await client.recoverTaskCreation(ws, confirmation.operationId, signal);
      if (controller.signal.aborted) return;
      if (!receipt || !complete(confirmation, receipt)) setMessage("No receipt is currently visible for this confirmation. The outcome is still unknown.");
    } catch {
      if (!controller.signal.aborted) setMessage("Could not check the original confirmation. Try again when access is available.");
    } finally {
      if (!controller.signal.aborted) { transaction.current = null; setBusy(false); }
    }
  }

  const currentDraft = proposal?.kind === "draft";
  const agents = new Map(options.data?.choices.map(choice => [choice.agentProfileId, choice.name]));
  const agentName = chat?.agentName ?? agents.get(profile) ?? "Selected agent";
  const retiredDraft = currentDraft && optionsGeneration !== undefined && draftGeneration.current !== undefined && draftGeneration.current !== optionsGeneration;
  const reviewed = proposal?.kind === "reviewed" ? proposal.review : undefined;
  const stillEligible = reviewed && matchesTaskReview(reviewed.request, reviewed.receipt, taskReviewChoice(options.data, reviewed.request), ws);
  const dismiss = () => {
    if (transaction.current) return;
    save({ ...storedRef.current, draft: undefined }); setProposal(undefined); setMessage("Proposal dismissed.");
  };
  const edit = () => {
    if (!reviewed || proposal?.kind !== "reviewed") return;
    const configuration = reviewed.request.configuration;
    draft({ procedure: configuration.instructions, schedule: configuration.trigger.schedule, name: configuration.name,
      question: configuration.trigger.investigation.question }, proposal.version + 1, configuration);
    setMessage("");
  };

  return <>
    {chat?.children(route)}
    {management && !proposal && <div className="actions">
      <button type="button" disabled={!restored && !!stored.draft} onClick={() => {
        setRestored(true); draftGeneration.current = optionsGeneration;
        draft({ procedure: "", schedule: undefined }, 1);
        requestAnimationFrame(() => card.current?.focus());
      }}>Create task</button>
    </div>}
    {message && <p className="notice" role={currentDraft ? "alert" : "status"}>{message}</p>}
    {(currentDraft || reviewed) && <article ref={card} tabIndex={-1} className="card stack" aria-label="Proposed agent task">
      <h3>Proposed agent task</h3>
      <p>{management ? "Read-only Lambda Insights" : "Scripted task proposal · Read-only Lambda Insights"}</p>
      {retiredDraft && <p role="status">The scenario changed. Start a new proposal for the current scenario.</p>}
      {currentDraft && !retiredDraft && <>
        {!management && !proposal.seed.schedule && !proposal.configuration && <p>When should this investigation run? Enter a frequency in chat or choose a schedule below.</p>}
        {options.isPending && <p role="status">Checking eligible resources and consent…</p>}
        {options.isError && <p role="alert">Eligible resource and consent could not be checked. Try again when access is available.</p>}
        {management && <label>Eligible agent<select value={selectedProfile} disabled={busy} onChange={event => setProfile(event.target.value)}>
          <option value="">Choose an eligible agent</option>
          {[...agents].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select></label>}
        {management && options.data && agents.size === 0 && <p role="status">No agents have current background consent for an eligible Lambda resource.{" "}
          <button className="secondary" onClick={consent}>Open AWS connectors</button></p>}
        {(!management || agents.has(profile)) && <TaskConfigurationForm key={proposal.version} profile={profile} seed={proposal.seed} original={proposal.configuration}
          options={options.data} busy={busy} consent={consent} review={(configuration, generation) => { void review(configuration, generation); }}
          monitoringEditor={{ client, ws, current: options.isCurrent,
            origin: chat && optionsGeneration ? { agentProfileId: profile, generation: optionsGeneration } : undefined }} />}
      </>}
      {reviewed && (stillEligible ? <>
        <h4>{reviewed.request.configuration.name}</h4>
        <p role="status">Review ready.</p>
        <TaskConfigurationDetails {...reviewed.receipt} configuration={reviewed.request.configuration} mode={durable ? "durable" : mode} agentName={agentName}
          question={reviewed.receipt.executionInput.investigation.question} procedure={reviewed.receipt.executionInput.investigation.taskInstructions} />
        <div className="actions">
          {!durable && <button type="button" onClick={event => { if (event.nativeEvent.isTrusted) confirm(true); }}>Confirm and activate</button>}
          <button type="button" className="secondary" onClick={event => { if (event.nativeEvent.isTrusted) confirm(false); }}>Save task as draft</button>
        </div>
      </> : <p role="status">The reviewed profile or consent is unavailable. Edit and review the current configuration.</p>)}
      <div className="actions">
        {reviewed && <button type="button" className="secondary" onClick={edit}>Edit proposal</button>}
        <button type="button" className="secondary" disabled={busy} onClick={dismiss}>Dismiss proposal</button>
      </div>
    </article>}
    {proposal?.kind === "confirming" && <article className="card"><p role="status">Confirming task creation…</p></article>}
    {proposal?.kind === "unknown" && <article className="card stack" aria-label="Task confirmation recovery">
      <h3>Confirmation outcome unknown</h3>
      {proposal.confirmation.activate !== undefined && <p>Submitted action {proposal.confirmation.activate ? "Confirm and activate" : "Save task as draft"}</p>}
      <p role="status">{optionsGeneration !== undefined && optionsGeneration !== proposal.confirmation.generation ?
        "This confirmation belongs to a retired demo scenario." : "Check the original confirmation to recover a committed receipt."}</p>
      <div className="actions">
        <button type="button" disabled={busy} onClick={() => { void recover(proposal.confirmation); }}>{busy ? "Checking…" : "Check confirmation"}</button>
        {proposal.request && options.data?.generation === proposal.confirmation.generation && <button type="button" className="secondary" disabled={busy}
          onClick={event => { if (event.nativeEvent.isTrusted) retryConfirmation(); }}>Retry same confirmation</button>}
        {optionsGeneration !== undefined && optionsGeneration !== proposal.confirmation.generation &&
          <button type="button" className="secondary" disabled={busy} onClick={() => {
            save({ ...storedRef.current, pending: undefined }); setProposal(undefined); setMessage("");
          }}>Close retired confirmation</button>}
      </div>
    </article>}
    {chat?.investigator && <OriginatingNotifications client={client} ws={ws} profile={profile} agentName={agentName} canInvestigate={chat.canInvestigate} />}
    {chat && stored.references.map(reference => <CommittedTaskCard key={reference.operationId} client={client} ws={ws} mode={mode} agentName={agentName}
      reference={reference} options={options.data} optionsCurrent={options.isCurrent} readOptions={options.readLatest}
      consent={consent} openRun={chat.openRun} handoff={editTask?.taskId === reference.taskId ? editTask : undefined}
      suggestedTime={chooseTask?.localTime} closeHandoff={() => { setEditTask(undefined); setChooseTask(undefined); }} />)}
  </>;
}
