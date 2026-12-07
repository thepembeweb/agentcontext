import { useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { useCurrentRead } from "./current-connector-read";
import { ProfileEditor, keyOf, type Catalog } from "./profile-editor";
import { lazy } from "react";
const ScheduleForm = lazy(() => import("./scouts").then(m => ({ default: m.ScheduleForm })));
import { ErrorMessage } from "./ui";

type Props = { ws: string; client: AgentContextApiClient; catalog: Catalog; onDone(id: string): void; guided?: ((v: import("./builder-fields").Selection) => void) | undefined; openScouts?: (() => void) | undefined };
type Summary = Awaited<ReturnType<AgentContextApiClient["listAgentTemplates"]>>["versions"][number];
export const dependencies = {
  components: "Required graph, model, tool or skill unavailable",
  "github-resource": "Requires an eligible GitHub repository",
  "aws-resource": "Requires an eligible AWS Lambda function",
  "knowledge-scope": "Requires an authorised knowledge scope",
  "background-binding": "Requires an eligible Lambda Scout profile with current background consent"
};
export function TemplateLibrary(props: Props) {
  const { ws, client } = props;
  const list = useCurrentRead(["template-library",ws], true, signal => client.listAgentTemplates(ws, signal));
  const [selection, choose] = useState<{ ref: string; generation: number; configure: boolean } | null>(null);
  const selected = list.data?.generation === selection?.generation && list.data?.versions.find(v => keyOf(v) === selection?.ref);
  if (selected && selection) return <TemplateInspection {...props} key={selection.generation + "/" + selection.ref}
    version={selected} generation={selection.generation} configure={selection.configure} back={() => choose(null)} />;
  return <section><h3>Agent templates</h3><ErrorMessage error={list.error} />
    {!list.data && !list.isError && <p>Loading template versions…</p>}
    <div className="panel-grid">{list.data?.versions.map(v => {
      const select = (configure: boolean) => choose({ ref: keyOf(v), generation: list.data!.generation, configure });
      return <article key={keyOf(v)} className="card"><h3>{v.name}</h3><p>{v.description}</p>
        <p>Version {v.version} · {keyOf(v.archetype)}</p>
        {v.missing.map(d => <p key={d}>{dependencies[d]}</p>)}
        {props.guided && v.configurable && <button onClick={() => list.isCurrent() && props.guided?.({ id:v.id,version:v.version,generation:list.data!.generation })}>Guided builder for {v.name}</button>}{" "}
        <button className="secondary" onClick={() => select(false)}>Inspect {v.name} v{v.version}</button>{" "}
        {v.configurable && v.kind !== "monitoring" && <button onClick={() => select(true)}>Configure {v.name}</button>}
      </article>;
    })}</div></section>;
}
function TemplateInspection({ client, ws, catalog, version, generation, configure, back, onDone, openScouts }:
  Props & { version: Summary; generation: number; configure: boolean; back(): void }) {
  const [editing, edit] = useState(configure);
  const detail = useCurrentRead(["template-version",ws,String(generation),keyOf(version)], true,
    signal => client.getAgentTemplateVersion(ws, version.id, version.version, signal));
  const d = detail.data?.generation === generation ? detail.data : undefined;
  const options = useCurrentRead(["template-targets",ws,String(generation)], !!d?.configurable && d.kind === "monitoring",
    signal => client.getTriggerOptions(ws, signal));
  const entry = d && catalog.archetypes.find(row => keyOf(row.definition) === keyOf(d.archetype));
  if (editing && d?.configurable && d.defaults && entry && d.kind !== "monitoring") {
    return <ProfileEditor client={client} ws={ws} catalog={catalog} source={d} onCancel={back} onDone={onDone}
      entry={{ definition: entry.definition, template: { name: d.name, requiredTools: d.requiredTools, optionalTools: d.optionalTools,
        defaultSkills: d.requiredSkills, ...d.defaults } }} />;
  }
  return <section className="stack"><div><button className="secondary" onClick={back}>Back to templates</button></div>
    <ErrorMessage error={detail.error || options.error} />
    {d && <><article className="card stack"><h3>{d.name} v{d.version}</h3><p>{d.description}</p>
      <dl className="details">{[
        ["Archetype",keyOf(d.archetype)], ["Graph", d.graph ? keyOf(d.graph) : "Unavailable"],
        ["Execution mode", d.executionMode === "simulated-graph" ? "Simulated graph" : d.executionMode === "browser-replay" ? "Browser replay" : d.executionMode === "controlled-graph" ? "Protected graph" : "Configuration preview"],
        ["Required tools",d.requiredTools.map(keyOf).join(", ")], ["Optional tools",d.optionalTools.map(keyOf).join(", ")],
        ["Required skills",d.requiredSkills.map(keyOf).join(", ")], ["Optional skills",d.optionalSkills.map(keyOf).join(", ")]
      ].map(([label,value]) => <div key={label}><dt>{label}</dt><dd>{value || "None visible"}</dd></div>)}</dl>
      {d.kind === "investigation" && <p>Each investigation accepts a question, a selected function and region, and optional incident and baseline windows.</p>}
      {d.kind === "knowledge" && <p>The graph answers a question using published evidence within the selected scopes. Retrieval rechecks access on every call.</p>}
      <h4>Configuration inputs</h4><ul>{d.inputs.map(f => <li key={f.key}>{f.label} · {f.required ? "Required" : "Optional"}
        {"defaultValue" in f && " · Default " + (f.defaultValue === "" ? "empty" : String(f.defaultValue))}</li>)}</ul>
      {d.missing.map(m => <p key={m}>{dependencies[m]}</p>)}
      {d.configurable && d.kind !== "monitoring" && <button onClick={() => edit(true)}>Configure {d.name}</button>}
      {d.kind === "monitoring" && <><p>Daily and weekly reports use the configured Scout schedule. Investigation handoff requires a separate authorised Insights binding.</p>
        {openScouts && <button className="secondary" onClick={openScouts}>Open Scout scheduling</button>}</>}
    </article>
    {d.kind === "monitoring" && d.configurable && options.data?.generation === generation && <ScheduleForm client={client} ws={ws}
      options={options.data} valid={options.isCurrent} saved={() => {}} preview={{ id: d.id, version: d.version }} />}</>}
  </section>;
}
