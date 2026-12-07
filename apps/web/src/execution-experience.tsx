import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { AgentContextApiClient } from "@agentcontext/api-client";
import { githubRepositoryInvestigationSchema } from "@agentcontext/contracts/github-reads";
import { JiraTaskRequestDto } from "@agentcontext/contracts/jira-write";
import { RunStartDto, type RunSummary } from "@agentcontext/contracts";
import { OperationReview } from "./operation-review";
import { RunInspector } from "./run-inspector";
import { ErrorMessage } from "./ui";
import { Readiness } from "./profile-editor";
import { TaskConversation } from "./task-conversation";
type Props = {
  client: AgentContextApiClient;
  ws: string;
  mode: "mock" | "simulated" | "live";
  history: boolean;
  evaluate?: ((run:string)=>void) | undefined;
  explore: (run: string, after?: string) => void;
  profile?: string | undefined;
  manage: (id: string) => void;
  conversationScope: string;
  consent(): void;
};
export function Composer({
  client,
  ws,
  id,
  kind,
  targets,
  test,
  routeMessage,
  started
}: {
  client: AgentContextApiClient;
  ws: string;
  id: string;
  kind: "knowledge" | "investigator" | "workflow" | "repository";
  targets: { region: string; resource: string }[];
  test?: { versionId: string; ordinal: number; generation: number; skill?: { id: string; version: number }; current(): boolean };
  routeMessage?: ((message: string) => boolean) | undefined;
  started: (r: RunSummary) => void;
}) {
  const [question, setQuestion] = useState(""),
    [target, setTarget] = useState(""),
    [region, setRegion] = useState(""),
    [windows, setWindows] = useState<string[]>(["", "", "", ""]);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    lock = useRef(false);
  const lifetime = useRef(new AbortController());
  useLayoutEffect(() => {
    lifetime.current = new AbortController();
    return () => lifetime.current.abort();
  }, []);
  const attempt = useRef<{ signature: string; key: string } | null>(null);
  const examples =
    kind === "knowledge"
      ? [
          "Which service handles checkout order processing?",
          "What does our troubleshooting runbook recommend?",
          "What information is missing about retries?"
        ]
      : kind === "repository" ? ["Inspect the repository structure and summarize the architecture described in docs/README.md."] : ["Why has duration increased?", "What is the current Lambda configuration?"];
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (lock.current || (test && !test.current())) return;
    if (routeMessage?.(question.trim())) {
      setQuestion("");
      setError("");
      return;
    }
    const resource = targets.find((r) => JSON.stringify([r.region, r.resource]) === target);
    function utc(value: string | undefined) {
      const time = Date.parse((value ?? "") + "Z");
      return Number.isFinite(time) ? new Date(time).toISOString() : "";
    }
    function windowAt(i: number) {
      return windows[i] || windows[i + 1] ? { start: utc(windows[i]), end: utc(windows[i + 1]) } : undefined;
    }
    const input = kind === "workflow" ? {jiraTask:{question:JiraTaskRequestDto.shape.question.value}} :
      kind === "repository" ? { repositoryQuestion: { question } } : kind === "knowledge"
        ? { knowledgeQuestion: { question } }
        : {
            investigation: {
              question,
              resource: resource?.resource,
              region: resource?.region || region || undefined,
              incident: windowAt(0),
              baseline: windowAt(2)
            }
          };
    const signature = JSON.stringify([ws, id, test?.versionId, test?.skill, test?.generation, input]);
    if (attempt.current?.signature !== signature) attempt.current = { signature, key: crypto.randomUUID() };
    const parsed = RunStartDto.safeParse({ agentProfileId: id, idempotencyKey: attempt.current.key, ...(test && { expectedProfileVersionId:test.versionId, ...(test.skill && {expectedPersonalSkill:test.skill, expectedGeneration:test.generation}) }), ...input });
    if (!parsed.success) {
      setError(
        "Review the question, resource and UTC windows. Each window needs an increasing start and end within two hours."
      );
      return;
    }
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const run = await client.startAgentRun(ws, parsed.data, lifetime.current.signal);
      if (lifetime.current.signal.aborted) return;
      if (run.agentProfileId !== id || (test && (!test.current() || run.profileVersion !== test.ordinal || run.simulationGeneration !== test.generation)))
        throw new Error("Access or profile version changed. Inspect the execution in your workspace history.");
      attempt.current = null;
      setQuestion("");
      started(run);
    } catch (e) {
      if (!lifetime.current.signal.aborted) setError(e instanceof Error ? e.message : "Submission unavailable. Retry this question to recover the same execution.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  if (kind === "workflow") return <form className="card stack" onSubmit={submit}>
    <h3>Checkout investigation follow-up</h3><p>Request an independent review before creating a Task in the synthetic Jira project.</p>
    {error && <p role="alert">{error}</p>}<button disabled={busy}>Propose checkout Task</button>
  </form>;
  return (
    <form className="card stack" onSubmit={submit}>
      <h3>{test ? "Test your agent" : "Ask a question"}</h3>
      <p>{routeMessage ? "Ask a question for immediate investigation, or describe read-only Lambda work to schedule." :
        "Each question starts a separate execution with its own context and budget."}</p>
      <label>
        Question
        <textarea
          id={routeMessage ? "agent-interaction-question" : undefined}
          rows={3}
          maxLength={1200}
          required
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }}
        />
      </label>
      <small>Enter to send · Shift+Enter for a new line</small>
      <details>
        <summary>Suggested questions</summary>
        {examples.map((q) => (
          <button type="button" key={q} className="quiet" onClick={() => setQuestion(q)}>
            {q}
          </button>
        ))}
      </details>
      {kind === "investigator" && (
        <details>
          <summary>Investigation scope and UTC windows</summary>
          <label>
            Region
            <select
              value={region}
              onChange={(e) => {
                setRegion(e.target.value);
                setTarget("");
              }}
            >
              <option value="">Profile regions</option>
              {[...new Set(targets.map((t) => t.region))].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
          <label>
            Function
            <select value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="">Use the question</option>
              {targets
                .filter((t) => !region || t.region === region)
                .map((t) => (
                  <option key={t.resource + t.region} value={JSON.stringify([t.region, t.resource])}>
                    {t.resource} · {t.region}
                  </option>
                ))}
            </select>
          </label>
          {["Incident start", "Incident end", "Baseline start", "Baseline end"].map((s, i) => (
            <label key={s}>
              {s} (UTC)
              <input
                type="datetime-local"
                step={60}
                value={windows[i]}
                onChange={(e) => setWindows((w) => w.map((v, n) => (n === i ? e.target.value : v)))}
              />
            </label>
          ))}
        </details>
      )}
      {error && <p role="alert">{error}</p>}
      <button disabled={busy || !question.trim()}>{busy ? "Submitting…" : test ? "Run test" : "Send question"}</button>
    </form>
  );
}
export default function ExecutionExperience({ client, ws, mode, history, profile, manage, explore, evaluate, conversationScope, consent }: Props) {
  const conversationKey = `agentcontext-task-chat/v1/${mode}/${conversationScope}`;
  const profileKey = conversationKey + "/profile";
  const [selected, select] = useState(() => {
    if (profile || history || mode === "live") return profile ?? "";
    try { return sessionStorage.getItem(profileKey) ?? ""; } catch { return ""; }
  }),
    [run, setRun] = useState<RunSummary | null>(null),
    [after, setAfter] = useState<string | undefined>();
  const agents = useQuery({ queryKey: ["agents", ws], queryFn: () => client.listAgents(ws) });
  const detail = useQuery({
    queryKey: ["profile-detail", ws, selected],
    queryFn: () => client.getProfileConfiguration(ws, selected),
    enabled: !!selected,
    refetchInterval: 5000
  });
  const rows = useQuery({
    queryKey: ["personal-runs", ws, after],
    queryFn: () => client.listAgentRuns(ws, after),
    enabled: history,
    refetchInterval: 3000
  });
  const d = detail.isError ? undefined : detail.data;
  const version = d?.versions.find((v) => v.id === d.profile.currentVersionId)?.configuration;
  const repository = version?.modelConfiguration.outputSchema?.id === githubRepositoryInvestigationSchema.id &&
    version.modelConfiguration.outputSchema.version === githubRepositoryInvestigationSchema.version;
  const aws = useQuery({
    queryKey: ["binding-aws", ws],
    queryFn: () => client.discoverAwsConnectors(ws),
    enabled: !!selected && d?.archetype === "investigator" && !repository,
    refetchInterval: 5000
  });
  const targets = aws.isError
    ? []
    : (aws.data?.flatMap((c) =>
        c.resources
          .filter((r) =>
            version?.connectorBindings.some(
              (b) =>
                b.connectorId === c.id &&
                b.regions?.includes(r.region) &&
                b.resourceIds.includes(r.providerResourceId) &&
                b.requiredCapabilities.every((cap) => r.capabilities.some((v) => v === cap))
            )
          )
          .map((r) => ({ region: r.region, resource: r.providerResourceId }))
      ) ?? []);
  const ready = !!d?.effectiveReadiness.ready && (d.archetype === "knowledge" || d.archetype === "investigator" || (d.archetype === "workflow" && mode === "simulated"));
  function composer(routeMessage?: (message: string) => boolean) {
    return ready && d && (d.archetype === "knowledge" || d.archetype === "investigator" || d.archetype === "workflow") && <Composer
      key={selected} client={client} ws={ws} id={selected} kind={repository ? "repository" : d.archetype} targets={targets} started={setRun}
      routeMessage={d.archetype === "workflow" || repository ? undefined : routeMessage} />;
  }
  return (
    <section className="execution-experience">
      <div className="page-heading">
        <div>
          <h2>{history ? "Executions" : "My Agents"}</h2>
          <p>
            {mode === "mock"
              ? "Browser replay · Synthetic responses without collected tool evidence."
              : mode === "live" ? "Live execution" : "Simulated execution · Compiled agent graph with scripted providers."}
          </p>
        </div>
      </div>
      {history && <OperationReview key={ws} client={client} ws={ws} />}
      {history ? (
        <article className="card">
          <h3>Your execution history</h3>
          <ErrorMessage error={rows.error} />
          {!rows.isError &&
            rows.data &&
            (rows.data.runs.length === 0 ? (
              <p>No executions in this workspace.</p>
            ) : (
              <ul className="clean-list">
                {rows.data.runs.map((r) => (
                  <li key={r.id}>
                    <button className="quiet" onClick={() => setRun(r)}>
                      {r.kind === "monitoring" ? "Lambda Scout" : r.kind === "jiraTask" ? "Checkout follow-up" : r.kind === "investigation" ? "Lambda Insights" : "Knowledge Assistant"} · v{r.profileVersion} ·{" "}
                      {r.status} · {r.createdAt}
                    </button>
                  </li>
                ))}
              </ul>
            ))}
          {after && <button onClick={() => setAfter(undefined)}>Newest executions</button>}
          {rows.data?.next && <button onClick={() => setAfter(rows.data!.next!)}>Older executions</button>}
        </article>
      ) : (
        <>
          <article className="card">
            <label>
              Agent profile
              <select
                value={selected}
                onChange={(e) => {
                  select(e.target.value);
                  setRun(null);
                  if (mode !== "live") {
                    try { sessionStorage.setItem(profileKey, e.target.value); } catch { /* Conversation storage is optional. */ }
                  }
                }}
              >
                <option value="">Choose a profile</option>
                {agents.data?.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} · {a.status}
                  </option>
                ))}
              </select>
            </label>
            <ErrorMessage error={agents.error ?? detail.error} />
            {d && (
              <>
                <h3>{d.profile.name}</h3>
                <p>
                  {d.archetype} · {d.profile.status} · {version ? "Version " + version.version : "Configuration unavailable"}{" "}
                  · Personal selection {d.effectiveReadiness.selectionStatus}
                  {d.privateSelection && " · " + d.privateSelection.id + " v" + d.privateSelection.version}
                </p>
                <p role="status">{d.effectiveReadiness.ready ? "Ready to execute" : "Execution unavailable"}</p>
                {!d.effectiveReadiness.ready && (
                  <>
                    <Readiness value={d.readiness} />
                    <p>{d.effectiveReadiness.issue}</p>
                    <button onClick={() => manage(selected)}>Review profile configuration</button>
                  </>
                )}
              </>
            )}
          </article>
          {d?.archetype === "workflow" && mode === "mock" && <p>Creating a synthetic Jira Task requires simulated server mode.</p>}
          {mode !== "live" && selected ? <TaskConversation key={selected} client={client} ws={ws} profile={selected}
            agentName={d?.profile.name ?? "Lambda Insights"} investigator={d?.archetype === "investigator"} canInvestigate={ready}
            storageKey={conversationKey + "/" + selected} mode={mode} consent={consent} openRun={explore}>{composer}</TaskConversation> : composer()}
        </>
      )}
      {run && <button className="secondary" onClick={() => explore(run.id,after)}>Open execution in Trace Explorer</button>}
      {run && <RunInspector key={JSON.stringify([ws,run.simulationGeneration,run.id])} client={client} ws={ws} initial={run} mode={mode} evaluate={evaluate} />}
    </section>
  );
}
