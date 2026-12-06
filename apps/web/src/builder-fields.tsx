import { useLayoutEffect, useRef } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { keyOf, type Catalog } from "./profile-editor";

export type Definition = Awaited<ReturnType<AgentContextApiClient["getAgentTemplateVersion"]>>;
export type Configuration = Parameters<AgentContextApiClient["validateAgentTemplate"]>[1];
export type Validation = Awaited<ReturnType<AgentContextApiClient["validateAgentTemplate"]>>;
export type Pin = Configuration["template"];
export type Field = Definition["inputs"][number];
export type Receipt = { profileId: string; versionId: string; template: Pin; generation: number };
export type Selection = Pin & { generation: number };
export type ScoutHandoff = { generation: number; preview: NonNullable<Validation["scout"]>; template: Pin };
export const samePin = (a: Pin, b: Pin) => a.id === b.id && a.version === b.version;
export const modeLabel = (mode: Definition["executionMode"]) => ({
  "browser-replay": "Browser replay", "simulated-graph": "Simulated graph", "configuration-only": "Configuration preview",
  "controlled-graph": "Protected graph"
})[mode];

const names: Record<string, string> = {
  "lambda-list": "Find Lambda functions", "lambda-config": "Inspect Lambda configuration",
  "lambda-metrics": "Analyse Lambda performance metrics", "lambda-logs": "Inspect recent Lambda logs",
  "search-published": "Consult published knowledge", "exact-citation": "Cite the source of an answer",
  "answer-published-knowledge": "Answer questions using published evidence",
  "investigate-lambda-latency": "Investigate slow Lambda responses"
};
export const capability = (ref: Pin, catalog: Catalog) => names[ref.id] ??
  [...catalog.tools, ...catalog.skills].find(row => samePin(row.definition, ref))?.definition.name ?? ref.id;
export function defaults(d: Definition): Configuration {
  const inputs: Configuration["inputs"] = {};
  for (const f of d.inputs) {
    if (f.type === "multiline") inputs[f.key] = f.defaultValue;
    if (f.type === "integer") inputs[f.key] = f.defaultValue;
  }
  return { template: { id: d.id, version: d.version }, generation: d.generation, inputs, optionalTools: [], optionalSkills: [] };
}
export const fieldTypes = new Set<Field["type"]>(["string","multiline","integer","aws-connector","github-connector","github-repositories","lambda-resources","knowledge-scopes",
  "trigger-binding","lambda-monitoring","trigger-schedule","scout-policy"]);

export function useLatestCheck(check: () => boolean) {
  const latest = useRef(check);
  useLayoutEffect(() => { latest.current = check; return () => { latest.current = () => false; }; });
  return () => latest.current();
}

export function DetailField({ field, inputs, update }: {
  field: Field; inputs: Configuration["inputs"]; update(value: Partial<Configuration["inputs"]>): void
}) {
  const label = field.label + (field.required ? " (required)" : "");
  switch (field.type) {
    case "string": return <label>{label}<input required={field.required} maxLength={field.maxLength}
      value={inputs[field.key] ?? ""} onChange={e => update({ [field.key]: e.target.value })}/></label>;
    case "multiline": return <label>{label}<textarea rows={2} required={field.required} maxLength={field.maxLength}
      value={inputs[field.key] ?? ""} onChange={e => update({ [field.key]: e.target.value })}/></label>;
    case "integer": return <details><summary>Response length</summary><label>{label}
      <input type="number" step={1} min={field.minimum} max={field.maximum} required={field.required}
        value={inputs[field.key] ?? ""} onChange={e => update({ [field.key]: e.target.value === "" ? undefined : e.target.valueAsNumber })}/>
      <small>Caps the length of each response. The default is {field.defaultValue} tokens.</small></label></details>;
    default: return null;
  }
}

export function Capabilities({ d, catalog, request, change }: {
  d: Definition; catalog: Catalog; request: Configuration; change(next: Configuration): void
}) {
  const tools = [...d.requiredTools, ...request.optionalTools];
  const toggle = (group: "optionalTools" | "optionalSkills", ref: Pin, enabled: boolean) => {
    const next = { ...request, [group]: enabled ? [...request[group], ref] : request[group].filter(r => !samePin(r, ref)) };
    if (group === "optionalTools" && ref.id === "search-published" && !enabled) {
      next.inputs = { ...request.inputs };
      delete next.inputs.knowledgeScopes;
    }
    change(next);
  };
  return <div className="stack"><fieldset className="card"><legend>Included capabilities</legend>
    <ul>{[...d.requiredTools, ...d.requiredSkills].map(r => <li key={keyOf(r)}>{capability(r,catalog)}</li>)}</ul></fieldset>
    {(d.optionalTools.length + d.optionalSkills.length > 0) && <fieldset className="card"><legend>Optional capabilities</legend>
    {(["optionalTools","optionalSkills"] as const).map(group => d[group].map(ref => {
      const checked = request[group].some(r => samePin(r, ref));
      const needed = group === "optionalSkills" ? catalog.skills.find(s => samePin(s.definition,ref))?.definition.tools ?? [] : [];
      const missing = needed.filter(t => !tools.some(r => samePin(r,t)));
      return <label key={keyOf(ref)} className="check"><input type="checkbox" checked={checked} disabled={!checked && missing.length > 0}
        onChange={e => toggle(group,ref,e.target.checked)}/><span>{capability(ref,catalog)}
        {needed.length > 0 && <small>Requires {needed.map(r => capability(r,catalog)).join(", ")}.</small>}</span></label>;
    }))}</fieldset>}</div>;
}
