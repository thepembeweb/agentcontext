import { useLayoutEffect, useRef, useState } from "react";
import { AgentContextApiError, type AgentContextApiClient } from "@agentcontext/api-client";
import { AgentDatasetInputDto, referenceOrigins, type RunSummary } from "@agentcontext/contracts";
import type { CitationPointer } from "@agentcontext/contracts/knowledge-assistant";
import { useCurrentRead } from "./current-connector-read";
import {
  Choice,
  RuleEditor,
  emptyTool,
  type DatasetCase,
  type DatasetInput,
  type ToolRef
} from "./evaluation-rules";
import { anchorEvidence, eligible, permits, sourceEvidence, SourceSearch, type Dataset } from "./dataset-evidence";
import { pointerKey, type WorkspaceClient } from "./execution-evidence";

type DraftCase = DatasetCase & { withdrawn?: boolean };
type Draft = Omit<DatasetInput, "cases"> & { cases: DraftCase[] };
const assertion = (): DatasetCase["assertions"][number] => ({
  id: crypto.randomUUID(),
  required: true,
  rule: { kind: "task", outcome: "answered" }
});
const newCase = (): DraftCase => ({
  id: crypto.randomUUID(),
  name: "",
  referenceExecutionId: "",
  referenceAnswer: null,
  assertions: [assertion()],
  harmonicMetrics: [],
  expectedSources: []
});
function clearAnchor(c: DraftCase, id: string): DraftCase {
  return {
    ...c,
    referenceExecutionId: id,
    referenceAnswer: c.referenceOrigin === "reviewer-authored" ? c.referenceAnswer : null,
    withdrawn: c.withdrawn || !!c.expectedSources?.length,
    expectedSources: [],
    assertions: c.assertions.map((a) =>
      a.rule.kind === "citation" ? { ...a, rule: { kind: "citation", revisionId: "" } } : a
    )
  };
}
const uniqueSources = (sources: CitationPointer[]) => [
  ...new Map(sources.map((s) => [pointerKey(s), s])).values()
];
function caseCitations(
  expected: CitationPointer[],
  anchor: Awaited<ReturnType<typeof anchorEvidence>> | null | undefined
) {
  if (!anchor) return [];
  return uniqueSources([...expected, ...anchor.citations].filter((p) => permits(anchor.scopes, p)));
}
async function readBindings(
  client: AgentContextApiClient,
  ws: string,
  anchors: RunSummary[],
  sources: CitationPointer[],
  signal: AbortSignal
) {
  const [catalog, proofs, exact] = await Promise.all([
    client.getAgentCatalog(ws, signal),
    Promise.all(
      anchors.map(async (r) => [r.id, await eligible(() => anchorEvidence(client, ws, r, signal))] as const)
    ),
    sourceEvidence(client, sources, signal)
  ]);
  return {
    tools: catalog.tools
      .filter((t) => t.registered)
      .map((t) => ({ id: t.definition.id, version: t.definition.version })),
    anchors: new Map(proofs),
    exact
  };
}
function validCase(c: DraftCase, bindings: Awaited<ReturnType<typeof readBindings>>): DraftCase {
  const anchor = bindings.anchors.get(c.referenceExecutionId);
  let current = c;
  if (c.referenceExecutionId && !anchor) current = clearAnchor(c, "");
  const chosen = current.expectedSources ?? [];
  const sources = chosen.filter((p) => anchor && permits(anchor.scopes, p) && bindings.exact.get(pointerKey(p)));
  if (sources.length !== chosen.length)
    current = {
      ...current,
      expectedSources: sources,
      withdrawn: true,
      referenceAnswer: current.referenceOrigin === "published-source" ? null : current.referenceAnswer
    };
  const citations = caseCitations(sources, anchor);
  const validTool = (t: ToolRef) => !t.id || bindings.tools.some((v) => v.id === t.id && v.version === t.version);
  const assertions = current.assertions.map((a) => {
    const r = a.rule;
    if (
      r.kind === "citation" &&
      r.revisionId &&
      ((r.source && !bindings.exact.get(pointerKey(r.source))) ||
        !citations.some(
          (p) => p.revisionId === r.revisionId && (!r.source || pointerKey(r.source) === pointerKey(p))
        ))
    ) {
      return { ...a, rule: { kind: "citation" as const, revisionId: "" } };
    }
    if ("tool" in r && !validTool(r.tool)) return { ...a, rule: { ...r, tool: emptyTool } };
    if (r.kind === "ordered" && r.tools.some((t) => !validTool(t)))
      return { ...a, rule: { ...r, tools: r.tools.map((t) => (validTool(t) ? t : emptyTool)) } };
    return a;
  });
  return assertions.some((a, i) => a !== current.assertions[i]) ? { ...current, assertions } : current;
}

export function checkedDatasetInput(draft: Draft, bindings: Awaited<ReturnType<typeof readBindings>> | undefined) {
  if (!bindings || draft.cases.some((c) => c.withdrawn)) return null;
  const parsed = AgentDatasetInputDto.safeParse({
    ...draft,
    cases: draft.cases.map(({ withdrawn: _, referenceOrigin, ...row }) =>
      row.referenceAnswer && referenceOrigin ? { ...row, referenceOrigin } : row
    )
  });
  if (!parsed.success) return null;
  // Reconciliation returns the same case only when every protected selection is still eligible.
  // A submit must reject a changed case, never post the reconciled replacement.
  return parsed.data.cases.every(
    (c) => bindings.anchors.get(c.referenceExecutionId) && validCase(c, bindings) === c
  )
    ? parsed.data
    : null;
}

export function DatasetEditor({
  client,
  ws,
  seed,
  runs,
  visible,
  current,
  saved,
  conflict
}: WorkspaceClient & {
  seed: Dataset | undefined;
  runs: RunSummary[];
  visible: boolean;
  current: () => boolean;
  saved: (id: string) => void;
  conflict: () => void;
}) {
  const [draft, set] = useState<Draft>(() =>
    seed
      ? { name: seed.name, description: seed.description, cases: seed.cases }
      : { name: "", description: "", cases: [newCase()] }
  );
  const [active, edit] = useState(0),
    [busy, setBusy] = useState(false),
    [notice, notify] = useState("");
  const action = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => action.current?.abort(), []);
  const anchors = runs.filter((r) => draft.cases.some((c) => c.referenceExecutionId === r.id));
  const pointers = uniqueSources(
    draft.cases.flatMap((c) => [
      ...(c.expectedSources ?? []),
      ...c.assertions.flatMap(({ rule }) => (rule.kind === "citation" && rule.source ? [rule.source] : []))
    ])
  );
  const bindings = useCurrentRead(
    [
      "dataset-bindings",
      ws,
      JSON.stringify(anchors.map((r) => [r.id, r.simulationGeneration])),
      JSON.stringify(pointers)
    ],
    visible,
    (signal) => readBindings(client, ws, anchors, pointers, signal)
  );
  useLayoutEffect(() => {
    const data = bindings.data;
    if (!data) return;
    set((prev) => {
      const cases = prev.cases.map((c) => validCase(c, data));
      return cases.some((c, i) => c !== prev.cases[i]) ? { ...prev, cases } : prev;
    });
  }, [bindings.data]);
  function change(next: DraftCase) {
    set((prev) => ({ ...prev, cases: prev.cases.map((c, i) => (i === active ? next : c)) }));
  }
  const c = draft.cases[active]!;
  const anchor = bindings.data?.anchors.get(c.referenceExecutionId);
  const searchContext = visible && anchor ? JSON.stringify([c.id, c.referenceExecutionId, anchor.scopes]) : null;
  const activeSearch = useRef<string | null>(null);
  useLayoutEffect(() => {
    activeSearch.current = searchContext;
    return () => {
      activeSearch.current = null;
    };
  }, [searchContext]);
  async function save() {
    if (action.current || !visible) return;
    const input = checkedDatasetInput(draft, bindings.data);
    if (!input || !current() || !bindings.isCurrent()) return;
    const request = new AbortController();
    action.current = request;
    setBusy(true);
    notify("");
    try {
      const row = seed
        ? await client.createAgentDatasetVersion(
            ws,
            seed.id,
            { ...input, expectedVersion: seed.version },
            request.signal
          )
        : await client.createAgentDataset(ws, input, request.signal);
      if (!request.signal.aborted) saved(row.id);
    } catch (error) {
      if (!request.signal.aborted) {
        if (error instanceof AgentContextApiError && error.details.code === "CONFLICT") conflict();
        else notify("Could not save the reviewed version. Check current anchors, sources and assertions.");
      }
    } finally {
      if (!request.signal.aborted) {
        action.current = null;
        setBusy(false);
      }
    }
  }
  if (!visible || !bindings.data) return <p role="status">Checking current dataset and selector access…</p>;
  const sources = caseCitations(c.expectedSources ?? [], anchor);
  const addSource = (context: string, p: CitationPointer) => {
    if (
      context !== activeSearch.current ||
      context !== searchContext ||
      !anchor ||
      !current() ||
      !bindings.isCurrent() ||
      !permits(anchor.scopes, p)
    )
      return;
    set((prev) => ({
      ...prev,
      cases: prev.cases.map((row) =>
        row.id === c.id && row.referenceExecutionId === c.referenceExecutionId
          ? { ...row, withdrawn: false, expectedSources: uniqueSources([...(row.expectedSources ?? []), p]) }
          : row
      )
    }));
  };
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="panel-grid">
        <label>
          Dataset name
          <input
            maxLength={120}
            required
            value={draft.name}
            onChange={(e) => set({ ...draft, name: e.target.value })}
          />
        </label>
        <label>
          Description
          <input
            maxLength={500}
            value={draft.description}
            onChange={(e) => set({ ...draft, description: e.target.value })}
          />
        </label>
      </div>
      <div className="inline-form">
        <label>
          Case to edit
          <select value={active} onChange={(e) => edit(Number(e.target.value))}>
            {draft.cases.map((v, i) => (
              <option key={v.id} value={i}>
                {v.name || "Untitled case"}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="secondary"
          disabled={draft.cases.length >= 16}
          onClick={() => {
            set({ ...draft, cases: [...draft.cases, newCase()] });
            edit(draft.cases.length);
          }}
        >
          Add case
        </button>
        {draft.cases.length > 1 && (
          <button
            type="button"
            className="quiet"
            onClick={() => {
              set({ ...draft, cases: draft.cases.filter((_, i) => i !== active) });
              edit(0);
            }}
          >
            Remove case
          </button>
        )}
      </div>
      <label>
        Case name
        <input value={c.name} maxLength={120} onChange={(e) => change({ ...c, name: e.target.value })} />
      </label>
      <label>
        Input-anchor execution
        <select
          aria-label="Input-anchor execution"
          value={c.referenceExecutionId}
          onChange={(e) => change(clearAnchor(c, e.target.value))}
        >
          <option value="">Choose a terminal execution</option>
          {runs.map((r) => (
            <option key={r.id} value={r.id}>
              {r.kind} · v{r.profileVersion} · {r.status} · {r.id}
            </option>
          ))}
        </select>
      </label>
      <p>The anchor supplies the original input. Review the expected answer independently.</p>
      <Choice
        label="Golden answer origin"
        value={c.referenceOrigin ?? "execution-excerpt"}
        options={referenceOrigins}
        change={(referenceOrigin) => change({ ...c, referenceOrigin, referenceAnswer: null })}
      />
      <label>
        Golden answer
        <textarea
          maxLength={1200}
          value={c.referenceAnswer ?? ""}
          onChange={(e) =>
            change({
              ...c,
              referenceOrigin: c.referenceOrigin ?? "execution-excerpt",
              referenceAnswer: e.target.value || null
            })
          }
        />
      </label>
      {anchor && searchContext && (
        <SourceSearch
          key={searchContext}
          context={searchContext}
          client={client}
          scopes={anchor.scopes}
          add={addSource}
        />
      )}
      {!!c.expectedSources?.length && (
        <ul aria-label="Expected sources">
          {c.expectedSources.map((p) => (
            <li key={pointerKey(p)}>
              {Object.values(p).join(" · ")}
              <button
                type="button"
                className="quiet"
                onClick={() =>
                  change({
                    ...c,
                    expectedSources: c.expectedSources!.filter((s) => pointerKey(s) !== pointerKey(p)),
                    referenceAnswer: c.referenceOrigin === "published-source" ? null : c.referenceAnswer
                  })
                }
              >
                Remove source
              </button>
            </li>
          ))}
        </ul>
      )}
      {c.withdrawn && (
        <p role="alert">
          An expected source is unavailable. Select a fresh source or
          <button type="button" className="quiet" onClick={() => change({ ...c, withdrawn: false })}>
            Remove withdrawn expectation
          </button>
        </p>
      )}
      <datalist id="known-rubrics">
        <option value="reviewed-demo" />
      </datalist>
      {c.assertions.map((a) => (
        <div key={a.id}>
          <RuleEditor
            assertion={a}
            tools={bindings.data!.tools}
            sources={sources}
            harmonic={c.harmonicMetrics.includes(a.id)}
            toggle={(include) =>
              change({
                ...c,
                harmonicMetrics: include
                  ? [...c.harmonicMetrics, a.id]
                  : c.harmonicMetrics.filter((k) => k !== a.id)
              })
            }
            change={(value) =>
              change({
                ...c,
                assertions: c.assertions.map((v) => (v.id === a.id ? value : v)),
                harmonicMetrics:
                  value.rule.kind === "quality" ? c.harmonicMetrics : c.harmonicMetrics.filter((id) => id !== a.id)
              })
            }
          />
          <button
            type="button"
            className="quiet"
            onClick={() =>
              change({
                ...c,
                assertions: c.assertions.filter((v) => v.id !== a.id),
                harmonicMetrics: c.harmonicMetrics.filter((id) => id !== a.id)
              })
            }
          >
            Remove assertion
          </button>
        </div>
      ))}
      <button
        type="button"
        className="secondary"
        disabled={c.assertions.length >= 32}
        onClick={() => change({ ...c, assertions: [...c.assertions, assertion()] })}
      >
        Add assertion
      </button>
      {notice && <p role="alert">{notice}</p>}
      <button disabled={!checkedDatasetInput(draft, bindings.data) || busy}>Save immutable version</button>
    </form>
  );
}
