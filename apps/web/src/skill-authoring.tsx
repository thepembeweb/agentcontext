import { useLayoutEffect, useRef, useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { authoringLimits } from "@agentcontext/contracts";
import type {
  AuthoringCommandDto as Command,
  AuthoringSessionDto as Session,
  RunSummary
} from "@agentcontext/contracts";
import { samePin, useLatestCheck, type Pin } from "./builder-fields";
import { useCurrentRead } from "./current-connector-read";
import { Composer } from "./execution-experience";
import { RunInspector } from "./run-inspector";
import { keyOf } from "./profile-editor";

export type SessionPointer = { id: string; generation: number; uncertain: boolean };
type Props = {
  ws: string;
  client: AgentContextApiClient;
  pointers: Map<string, SessionPointer>;
  base: Pin | null;
  initialProfile?: string | undefined;
  mode: "mock" | "simulated" | "live";
  library(): void;
};
type Field = keyof Session["confirmed"];
const labels: Record<Field, string> = {
  objective: "Task and procedure",
  decision: "Decision rule",
  window: "Observation window",
  evidence: "Evidence",
  exceptions: "Missing or conflicting evidence",
  output: "Expected output"
};
function useLifetime() {
  const controller = useRef(new AbortController());
  useLayoutEffect(() => {
    controller.current = new AbortController();
    return () => controller.current.abort();
  }, []);
  return controller;
}

export default function SkillAuthoring(props: Props) {
  const { ws, client, pointers } = props;
  const versions = useCurrentRead(["authoring-generation", ws], true, (s) => client.listAgentTemplates(ws, s));
  const [pointer, setPointer] = useState(() => pointers.get(ws));
  const remember = (next?: SessionPointer) => {
    if (next) pointers.set(ws, next);
    else pointers.delete(ws);
    setPointer(next);
  };
  if (!versions.data) return <p role="status">Checking workspace access…</p>;
  if (pointer && pointer.generation === versions.data.generation)
    return (
      <SessionReview
        key={pointer.id}
        {...props}
        pointer={pointer}
        close={() => {
          remember();
          props.library();
        }}
      />
    );
  return <ChooseTarget {...props} generation={versions.data.generation} remember={remember} />;
}

function ChooseTarget({
  ws,
  client,
  generation,
  base,
  remember,
  library,
  initialProfile
}: Props & { generation: number; remember(v: SessionPointer): void }) {
  const list = useCurrentRead(["authoring-agents", ws], true, (s) => client.listAgents(ws, s));
  const [id, choose] = useState(initialProfile ?? ""),
    [error, fail] = useState(""),
    [pending, wait] = useState(false);
  const lock = useRef(false),
    life = useLifetime();
  const detail = useCurrentRead(["authoring-target", ws, id], !!id, (s) => client.getProfileConfiguration(ws, id, s));
  const profile = detail.data?.profile;
  const version = detail.data?.versions.find((v) => v.id === profile?.currentVersionId);
  const archetype = version?.configuration?.archetype;
  const eligible =
    profile?.status === "active" && archetype?.version === 2 && ["investigator", "knowledge"].includes(archetype.id);
  async function start() {
    if (!eligible || !version || lock.current || !detail.isCurrent() || !list.isCurrent()) return;
    lock.current = true;
    wait(true);
    fail("");
    try {
      const saved = await client.startSkillAuthoring(
        ws,
        { profileId: id, versionId: version.id, generation, base },
        life.current.signal
      );
      if (!life.current.signal.aborted && saved.generation === generation && saved.profileId === id)
        remember({ id: saved.id, generation, uncertain: false });
    } catch (e) {
      if (!life.current.signal.aborted) fail(e instanceof Error ? e.message : "Session unavailable.");
    } finally {
      lock.current = false;
      wait(false);
    }
  }
  return (
    <section className="stack">
      <h2>{base ? "Revise a personal skill" : "Teach your agent a task"}</h2>
      <p>Scripted authoring · Choose the agent that will use this personal skill.</p>
      {base && <p>Starting version · {keyOf(base)}</p>}
      <label>
        Target agent
        <select disabled={pending} value={id} onChange={(e) => choose(e.target.value)}>
          <option value="">Choose an agent</option>
          {list.data?.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
      </label>
      {id && detail.data && !eligible && (
        <p role="status">
          Assisted skill authoring is unavailable for this profile. Choose an active Lambda Insights or Knowledge
          Assistant version.
        </p>
      )}
      {version && eligible && (
        <p>
          Profile version {version.version} · {version.id}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button disabled={!eligible || pending} onClick={() => void start()}>
          {pending ? "Starting…" : "Start authoring"}
        </button>
        <button className="secondary" onClick={library}>
          Back to skills
        </button>
      </div>
    </section>
  );
}

function SessionReview(props: Props & { pointer: SessionPointer; close(): void }) {
  const { client, ws, pointer } = props;
  const read = useCurrentRead(["authoring-session", ws, pointer.id], true, (s) =>
    client.getSkillAuthoring(ws, pointer.id, s)
  );
  const [pending, wait] = useState(""),
    [error, fail] = useState(""),
    [recovery, recover] = useState(pointer.uncertain);
  const lock = useRef(false),
    life = useLifetime();
  const v = read.data;
  async function act(command: Command) {
    if (!v || !read.isCurrent() || lock.current) return false;
    lock.current = true;
    wait(command.kind);
    fail("");
    if (command.kind === "publish") {
      pointer.uncertain = true;
      recover(true);
    }
    try {
      const response = await client.changeSkillAuthoring(
        ws,
        v.id,
        { revision: v.revision, command },
        AbortSignal.any([life.current.signal, AbortSignal.timeout(15000)])
      );
      if (life.current.signal.aborted || v.id !== response.id || v.generation !== response.generation) return false;
      if (command.kind === "discard") {
        props.close();
        return true;
      }
      if (
        command.kind === "publish" &&
        response.status === "published" &&
        response.published &&
        samePin(response.published, v.candidate)
      ) {
        pointer.uncertain = false;
        recover(false);
      }
      return true;
    } catch (e) {
      if (!life.current.signal.aborted) fail(e instanceof Error ? e.message : "The operation could not be confirmed.");
      return false;
    } finally {
      if (!life.current.signal.aborted) await read.refetch();
      lock.current = false;
      wait("");
    }
  }
  if (!v)
    return (
      <section>
        <p role="status">
          {read.error
            ? "This authoring session is unavailable. Check your current access or profile version."
            : "Checking authoring access…"}
        </p>
        {read.error && recovery && (
          <p>Publication remains unresolved. Review skill history before starting a new revision.</p>
        )}
        {read.error && <button onClick={props.close}>Return to skills</button>}
      </section>
    );
  const reviewPublication = recovery || ["publishing", "unconfirmed", "unpublished", "superseded"].includes(v.status);
  const outcome = v.published
    ? "This session published the private version."
    : v.status === "superseded"
      ? "A different publication committed this version. Review the current skill before starting a revision."
      : v.status === "unpublished"
        ? "This attempt did not commit. Review the current skill before starting a new session."
        : "Publication remains unresolved.";
  return (
    <section className="stack">
      <header>
        <h2>Personal skill authoring</h2>
        <p>
          {v.profileName} · {v.profileId} · {v.versionId} · Scripted authoring
        </p>
      </header>
      <p role="status">{pending ? "Processing " + pending + "…" : "Authoring status · " + v.status}</p>
      {error && <p role="alert">{error}</p>}
      {v.diagnostic && <p role="alert">{v.diagnostic}</p>}
      {pending === "publish" ? (
        <p>Waiting for the publication receipt…</p>
      ) : reviewPublication ? (
        <article className="card stack">
          <h3>Review publication outcome</h3>
          <p>
            {outcome} · {keyOf(v.candidate)}
          </p>
          <button onClick={props.library}>Inspect skill history</button>
          {v.published ? (
            <button
              onClick={() => {
                if (read.isCurrent()) {
                  pointer.uncertain = false;
                  recover(false);
                }
              }}
            >
              I have reviewed this attempt
            </button>
          ) : ["superseded", "unpublished"].includes(v.status) ? (
            <button disabled={!!pending} onClick={() => void act({ kind: "discard" })}>
              Finish publication review
            </button>
          ) : (
            <button disabled={!!pending || v.status === "publishing"} onClick={() => void act({ kind: "reconcile" })}>
              Check publication outcome
            </button>
          )}
        </article>
      ) : (
        <>
          {v.published ? (
            <Published {...props} session={v} current={read.isCurrent} />
          ) : (
            <DraftReview key={v.id} session={v} pending={pending} act={act} />
          )}
        </>
      )}
      <div className="actions">
        <button className="secondary" onClick={props.library}>
          Back to skills
        </button>
        {!reviewPublication && (
          <button className="quiet" disabled={!!pending} onClick={() => void act({ kind: "discard" })}>
            {v.published ? "Finish session" : "Discard session"}
          </button>
        )}
      </div>
    </section>
  );
}

function DraftReview({
  session: v,
  pending,
  act
}: {
  session: Session;
  pending: string;
  act(cmd: Command): Promise<boolean>;
}) {
  const [correction, correct] = useState<Field | null>(null),
    [answer, setAnswer] = useState("");
  const [edits, setEdits] = useState<Extract<Command, { kind: "edit" }>["content"] | null>(null);
  const field = correction ?? v.assessment.question?.field ?? "objective";
  const reviewable = !!v.draft && !v.pendingCorrection && ["draft", "validated", "confirmed"].includes(v.status);
  const canGenerate = v.status === "confirmed" || reviewable;
  const question = !correction && v.assessment.question;
  const ask = !!correction || (!v.pendingCorrection && v.status === "collecting");
  const content = edits ?? v.draft;
  const budgetSpent = v.calls >= authoringLimits.calls || v.tokens >= authoringLimits.tokens;
  return (
    <fieldset className="stack" disabled={!!pending && pending !== "validate"}>
      <legend>Review your task</legend>
      {v.assessment.issue && <p role="alert">{v.assessment.issue}</p>}
      {v.pendingCorrection && (
        <article className="card stack">
          <h3>Pending requirement correction</h3>
          <p>
            {labels[v.pendingCorrection.field]} · {v.pendingCorrection.text}
          </p>
          <p>
            The earlier draft is saved. Apply the correction to edit the draft manually, or abandon it to review the
            earlier requirements.
          </p>
          <button
            disabled={budgetSpent || v.turns >= authoringLimits.turns}
            onClick={() => void act({ kind: "answer", ...v.pendingCorrection! })}
          >
            Retry reassessment
          </button>
          <button onClick={() => void act({ kind: "applyCorrection" })}>Apply correction manually</button>
          <button onClick={() => void act({ kind: "abandonCorrection" })}>Abandon correction</button>
        </article>
      )}
      {ask && (
        <form
          className="card stack"
          onSubmit={(e) => {
            e.preventDefault();
            void act({ kind: "answer", field, text: answer }).then((ok) => {
              if (ok) {
                setAnswer("");
                correct(null);
              }
            });
          }}
        >
          <h3>{correction ? "Correct a requirement" : question ? "Clarification" : "Describe a task"}</h3>
          <label>
            {question ? question.text : labels[field]}
            <textarea
              aria-label={question ? question.text : labels[field]}
              required
              maxLength={1200}
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
            />
          </label>
          {question && question.suggestion && (
            <button className="quiet" type="button" onClick={() => setAnswer(question.suggestion!)}>
              Use suggestion · {question.suggestion}
            </button>
          )}
          <button disabled={!answer.trim()}>Submit answer</button>
        </form>
      )}
      {v.history.length > 0 && (
        <details>
          <summary>Recent questions and answers</summary>
          <ol aria-label="Authoring conversation">
            {v.history.map((turn, i) => (
              <li key={i}>
                <strong>{turn.prompt}</strong>
                <p>{turn.answer}</p>
              </li>
            ))}
          </ol>
        </details>
      )}
      {Object.keys(v.confirmed).length > 0 && (
        <article className="card">
          <h3>Captured requirements</h3>
          <dl>
            {Object.entries({ ...v.assessment.proposed, ...v.confirmed }).map(([key, text]) => (
              <div key={key}>
                <dt>
                  {labels[key as Field]} · {v.confirmed[key as Field] ? "Confirmed" : "Proposed"}
                </dt>
                <dd>
                  {text}{" "}
                  <button
                    className="quiet"
                    disabled={!!edits || (!!v.pendingCorrection && key !== v.pendingCorrection.field)}
                    onClick={() => {
                      correct(key as Field);
                      setAnswer(text ?? "");
                    }}
                  >
                    Correct {labels[key as Field].toLowerCase()}
                  </button>
                </dd>
              </div>
            ))}
          </dl>
        </article>
      )}
      {v.status === "review" && !v.pendingCorrection && (
        <button onClick={() => void act({ kind: "confirm" })}>Confirm captured requirements</button>
      )}
      {budgetSpent && !v.pendingCorrection && (
        <p>
          Model budget exhausted.{" "}
          {v.draft ? "You can review and edit the saved draft." : "Start a new session to generate a draft."}
        </p>
      )}
      {canGenerate && !v.pendingCorrection && !correction && !edits && (
        <button
          disabled={budgetSpent}
          className={reviewable ? "secondary" : ""}
          onClick={() => {
            if (
              !v.draft ||
              window.confirm("Replace the current draft with a new proposal based on the confirmed requirements?")
            )
              void act({ kind: "generate", replace: !!v.draft });
          }}
        >
          {v.draft ? "Regenerate draft" : "Generate skill draft"}
        </button>
      )}
      {reviewable && content && (
        <article className="card stack">
          <h3>Skill draft</h3>
          {v.draftRequirementsRevision !== v.requirementsRevision && (
            <p>
              These instructions reflect the earlier requirements. Edit and save them for the corrected requirements, or
              regenerate the draft.
            </p>
          )}
          {(["name", "description", "instructions"] as const).map((k) => (
            <label key={k}>
              {k === "name" ? "Skill name" : k === "description" ? "Description" : "Proposed instructions"}
              <textarea
                aria-label={k === "name" ? "Skill name" : k === "description" ? "Description" : "Proposed instructions"}
                rows={k === "instructions" ? 9 : 2}
                maxLength={k === "instructions" ? 8000 : k === "name" ? 100 : 2000}
                value={content[k]}
                onChange={(e) =>
                  setEdits({
                    name: content.name,
                    description: content.description,
                    instructions: content.instructions,
                    [k]: e.target.value
                  })
                }
              />
            </label>
          ))}
          <details>
            <summary>Required capabilities and contracts</summary>
            <p>{v.draft?.tools.map(keyOf).join(", ")}</p>
            <p>
              Output · {keyOf(v.outputSchema)} · Input ·{" "}
              {v.draft?.inputSchema ? keyOf(v.draft.inputSchema) : "Agent question"}
            </p>
          </details>
          {!correction &&
            (edits ? (
              <button
                disabled={!!pending}
                onClick={() => {
                  void act({ kind: "edit", content: edits }).then((ok) => {
                    if (ok) setEdits(null);
                  });
                }}
              >
                Save draft edits
              </button>
            ) : v.status === "validated" ? (
              <>
                <p role="status">
                  Validated for this profile version. Execution access is checked when you run the agent.
                </p>
                <button disabled={!!pending} onClick={() => void act({ kind: "publish" })}>
                  Publish private version
                </button>
              </>
            ) : v.draftRequirementsRevision === v.requirementsRevision ? (
              <button disabled={!!pending} onClick={() => void act({ kind: "validate" })}>
                Validate draft
              </button>
            ) : null)}
        </article>
      )}
    </fieldset>
  );
}

function Published({ ws, client, session: v, mode, current }: Props & { session: Session; current(): boolean }) {
  const detail = useCurrentRead(["authoring-selection", ws, v.id], true, (s) =>
    client.getProfileConfiguration(ws, v.profileId, s)
  );
  const [testing, test] = useState(false),
    [run, inspect] = useState<RunSummary | null>(null),
    [error, fail] = useState("");
  const [saving, save] = useState(false),
    lock = useRef(false),
    life = useLifetime();
  const d = detail.data,
    skill = v.published!,
    version = d?.versions.find((item) => item.id === v.versionId);
  const matching =
    d?.profile.currentVersionId === v.versionId && !!d.privateSelection && samePin(skill, d.privateSelection);
  const lambda = v.target === "investigation";
  const aws = useCurrentRead(["authoring-test-aws", ws, v.id], testing && lambda, (s) =>
    client.discoverAwsConnectors(ws, s)
  );
  const targets = (aws.data ?? []).flatMap((c) =>
    c.resources
      .filter((r) =>
        version?.configuration?.connectorBindings.some(
          (b) => b.connectorId === c.id && b.resourceIds.includes(r.providerResourceId) && b.regions?.includes(r.region)
        )
      )
      .map((r) => ({ region: r.region, resource: r.providerResourceId }))
  );
  const ready = useLatestCheck(
    () => !!matching && !!d?.effectiveReadiness.ready && current() && detail.isCurrent() && (!lambda || aws.isCurrent())
  );
  async function select() {
    if (lock.current || !current() || !detail.isCurrent() || !d) return;
    lock.current = true;
    save(true);
    fail("");
    try {
      const fresh = await client.getProfileConfiguration(ws, v.profileId, life.current.signal);
      if (
        fresh.profile.currentVersionId !== v.versionId ||
        fresh.selectionRevision !== d.selectionRevision ||
        !current() ||
        life.current.signal.aborted
      )
        throw new Error("The profile or selection changed. Review the current version.");
      await client.selectPrivateSkill(ws, v.profileId, {
        expectedVersionId: v.versionId,
        expectedRevision: fresh.selectionRevision,
        skill
      });
      if (!life.current.signal.aborted) await detail.refetch();
    } catch (e) {
      if (!life.current.signal.aborted) fail(e instanceof Error ? e.message : "Selection unavailable.");
    } finally {
      lock.current = false;
      save(false);
    }
  }
  return (
    <article className="card stack">
      <h3>Private version published</h3>
      <p>
        {v.draft?.name} · {keyOf(skill)}
      </p>
      {error && <p role="alert">{error}</p>}
      {matching ? (
        <>
          <p role="status">My agent uses {keyOf(skill)}</p>
          {!testing && (
            <button disabled={!d?.effectiveReadiness.ready} onClick={() => test(true)}>
              Test selected skill
            </button>
          )}
        </>
      ) : (
        <button
          disabled={saving || !d?.canSelectPrivate || d.profile.currentVersionId !== v.versionId}
          onClick={() => void select()}
        >
          Use this skill with my agent
        </button>
      )}
      {testing && matching && d?.effectiveReadiness.ready && version && (!lambda || aws.data) && (
        <>
          <p>
            {mode === "mock" ? "Browser replay" : mode === "live" ? "Live execution" : "Simulated LangGraph execution"} · Generation {v.generation}
          </p>
          <Composer
            client={client}
            ws={ws}
            id={v.profileId}
            kind={lambda ? "investigator" : "knowledge"}
            targets={targets}
            test={{ versionId: v.versionId, ordinal: version.version, generation: v.generation, skill, current: ready }}
            started={inspect}
          />
        </>
      )}
      {run && matching && <RunInspector key={run.id} client={client} ws={ws} mode={mode} initial={run} />}
    </article>
  );
}
