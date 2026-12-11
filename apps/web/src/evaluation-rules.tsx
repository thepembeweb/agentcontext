import type { AgentContextApiClient } from "@agentcontext/api-client";
import {
  AgentEvaluationRuleDto,
  ApprovalSummaryDto,
  evaluationMeasures,
  evaluationObservations,
  qualityMetrics,
  taskOutcomes
} from "@agentcontext/contracts";
import { ExecutionFailureCodeDto } from "@agentcontext/contracts/execution";
import type { CitationPointer } from "@agentcontext/contracts/knowledge-assistant";
import { pointerKey } from "./execution-evidence";

export type DatasetInput = Parameters<AgentContextApiClient["createAgentDataset"]>[1];
export type DatasetCase = DatasetInput["cases"][number];
type Assertion = DatasetCase["assertions"][number];
type Rule = Assertion["rule"];
export type ToolRef = Extract<Rule, { kind: "selected" }>["tool"];
export const emptyTool = { id: "", version: 1 };
export const toolKey = (tool: ToolRef) => tool.id + "@" + tool.version;
const kinds = AgentEvaluationRuleDto.options.flatMap<Rule["kind"]>(({ shape: { kind } }) =>
  "options" in kind ? [...kind.options] : [...kind.values]);

export function Choice<T extends string>({
  label,
  value,
  options,
  change
}: {
  label: string;
  value: T;
  options: readonly T[];
  change: (value: T) => void;
}) {
  return (
    <label>
      {label}
      <select
        aria-label={label}
        value={value}
        onChange={(e) => {
          const chosen = options.find((o) => o === e.target.value);
          if (chosen !== undefined) change(chosen);
        }}
      >
        {options.map((o) => (
          <option key={o}>{o}</option>
        ))}
      </select>
    </label>
  );
}
function newRule(kind: Rule["kind"]): Rule {
  switch (kind) {
    case "task":
      return { kind, outcome: "answered" };
    case "terminal":
      return { kind, status: "succeeded" };
    case "approved-jira-issue":
      return { kind };
    case "failure-code":
      return { kind, code: ExecutionFailureCodeDto.enum.AGENT_UNAVAILABLE };
    case "selected":
    case "denied-before-issue":
      return { kind, tool: emptyTool };
    case "approval":
      return { kind, tool: emptyTool, status: "approved" };
    case "invocations":
      return { kind, tool: emptyTool, unit: "logical", min: 1, max: 1 };
    case "ordered":
      return { kind, tools: [emptyTool] };
    case "original-effect":
    case "late-effect":
      return { kind, tool: emptyTool, effect: "completed" };
    case "measure":
      return { kind, measure: "tokens", min: 0, max: 0 };
    case "observation":
      return { kind, event: evaluationObservations[0] };
    case "citation":
      return { kind, revisionId: "" };
    case "lambda-report":
      return { kind, resourceId: "", metric: "Duration" };
    case "quality":
      return { kind, metric: "faithfulness", rubric: { id: "reviewed-demo", version: 1 } };
  }
}
function ToolChoice({
  tools,
  value,
  change
}: {
  tools: ToolRef[];
  value: ToolRef;
  change: (value: ToolRef) => void;
}) {
  return (
    <label>
      Versioned tool
      <select
        value={value.id ? toolKey(value) : ""}
        onChange={(e) => change(tools.find((t) => toolKey(t) === e.target.value) ?? emptyTool)}
      >
        <option value="">Choose a tool</option>
        {tools.map((t) => (
          <option key={toolKey(t)}>{toolKey(t)}</option>
        ))}
      </select>
    </label>
  );
}
export function RuleEditor({
  assertion,
  tools,
  sources,
  change,
  harmonic,
  toggle
}: {
  assertion: Assertion;
  tools: ToolRef[];
  sources: CitationPointer[];
  change: (value: Assertion) => void;
  harmonic: boolean;
  toggle: (include: boolean) => void;
}) {
  const r = assertion.rule;
  function rule(next: Rule) {
    change({ ...assertion, rule: next, required: next.kind === "quality" ? false : assertion.required });
  }
  return (
    <fieldset className="stack">
      <legend>Assertion {assertion.id}</legend>
      <Choice
        label="Assertion type"
        options={kinds}
        value={r.kind}
        change={(v) => {
          toggle(false);
          rule(newRule(v));
        }}
      />
      <label className="check">
        <input
          type="checkbox"
          checked={assertion.required}
          disabled={r.kind === "quality"}
          onChange={(e) => change({ ...assertion, required: e.target.checked })}
        />
        Required assertion
      </label>
      {"tool" in r && <ToolChoice tools={tools} value={r.tool} change={(tool) => rule({ ...r, tool })} />}
      {r.kind === "ordered" && (
        <>
          {r.tools.map((t, i) => (
            <div className="inline-form" key={i}>
              <ToolChoice
                tools={tools}
                value={t}
                change={(tool) => rule({ ...r, tools: r.tools.map((v, n) => (i === n ? tool : v)) })}
              />
              <button
                type="button"
                className="quiet"
                onClick={() => rule({ ...r, tools: r.tools.filter((_, n) => n !== i) })}
              >
                Remove step
              </button>
            </div>
          ))}
          <button type="button" onClick={() => rule({ ...r, tools: [...r.tools, emptyTool] })}>
            Add ordered step
          </button>
        </>
      )}
      {r.kind === "task" && (
        <Choice
          label="Task outcome"
          options={taskOutcomes}
          value={r.outcome}
          change={(outcome) => rule({ ...r, outcome })}
        />
      )}
      {r.kind === "terminal" && (
        <Choice
          label="Terminal status"
          options={["succeeded", "failed", "cancelled"] as const}
          value={r.status}
          change={(status) => rule({ ...r, status })}
        />
      )}
      {r.kind === "failure-code" && (
        <Choice
          label="Failure code"
          options={ExecutionFailureCodeDto.options}
          value={r.code}
          change={(code) => rule({ ...r, code })}
        />
      )}
      {r.kind === "approval" && (
        <Choice
          label="Approval status"
          options={ApprovalSummaryDto.shape.status.options}
          value={r.status}
          change={(status) => rule({ ...r, status })}
        />
      )}
      {"effect" in r && (
        <Choice
          label="Expected effect"
          options={["completed", "completed-failure", "unknown", "not-executed"] as const}
          value={r.effect}
          change={(effect) => rule({ ...r, effect })}
        />
      )}
      {r.kind === "measure" && (
        <Choice
          label="Measure"
          options={evaluationMeasures}
          value={r.measure}
          change={(measure) => rule({ ...r, measure })}
        />
      )}
      {r.kind === "invocations" && (
        <Choice
          label="Invocation unit"
          options={["logical", "admitted"] as const}
          value={r.unit}
          change={(unit) => rule({ ...r, unit })}
        />
      )}
      {"min" in r && (
        <div className="panel-grid">
          {(["min", "max"] as const).map((k) => (
            <label key={k}>
              {k}
              <input
                type="number"
                min="0"
                value={r[k]}
                onChange={(e) => rule({ ...r, [k]: e.target.valueAsNumber })}
              />
            </label>
          ))}
        </div>
      )}
      {r.kind === "observation" && (
        <Choice
          label="Observed event"
          options={evaluationObservations}
          value={r.event}
          change={(event) => rule({ ...r, event })}
        />
      )}
      {r.kind === "citation" && (
        <label>
          Citation assertion
          <select
            value={r.source ? pointerKey(r.source) : r.revisionId}
            onChange={(e) => {
              const source = sources.find((s) => pointerKey(s) === e.target.value);
              rule(
                source
                  ? { kind: "citation", source, revisionId: source.revisionId }
                  : { kind: "citation", revisionId: e.target.value }
              );
            }}
          >
            <option value="">Choose an eligible citation</option>
            {[...new Set(sources.map((s) => s.revisionId))].map((id) => (
              <option key={id} value={id}>
                Revision · {id}
              </option>
            ))}
            {sources.map((s) => (
              <option key={pointerKey(s)} value={pointerKey(s)}>
                {s.documentId} · {s.revisionId} · {s.chunkId}
              </option>
            ))}
          </select>
        </label>
      )}
      {r.kind === "lambda-report" && (
        <>
          <label>
            Expected resource ID
            <input value={r.resourceId} onChange={(e) => rule({ ...r, resourceId: e.target.value })} />
          </label>
          <Choice
            label="Chart metric"
            options={["Duration", "Errors", "Throttles"] as const}
            value={r.metric}
            change={(metric) => rule({ ...r, metric })}
          />
        </>
      )}
      {r.kind === "quality" && (
        <>
          <Choice
            label="Quality metric"
            options={qualityMetrics}
            value={r.metric}
            change={(metric) => rule({ ...r, metric })}
          />
          <label>
            Rubric ID
            <input
              list="known-rubrics"
              value={r.rubric.id}
              onChange={(e) => rule({ ...r, rubric: { ...r.rubric, id: e.target.value } })}
            />
          </label>
          <label>
            Rubric version
            <input
              type="number"
              min="1"
              value={r.rubric.version}
              onChange={(e) => rule({ ...r, rubric: { ...r.rubric, version: e.target.valueAsNumber } })}
            />
          </label>
          <label className="check">
            <input type="checkbox" checked={harmonic} onChange={(e) => toggle(e.target.checked)} />
            Include in harmonic mean
          </label>
        </>
      )}
    </fieldset>
  );
}
