import { useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import type { RunSummary } from "@agentcontext/contracts";
import { Composer } from "./execution-experience";
import { RunInspector } from "./run-inspector";
import { ProfileWizard } from "./builder-profile";
import type { useBuilderPublication } from "./builder-publication";
import { fieldTypes, modeLabel, samePin, useLatestCheck, type Receipt, type ScoutHandoff, type Selection } from "./builder-fields";
import { ScheduleForm } from "./scouts";
import { keyOf } from "./profile-editor";
import { dependencies } from "./template-library";
import { useCurrentRead } from "./current-connector-read";

type Props = { client: AgentContextApiClient; ws: string; mode: "mock" | "simulated" | "live"; initial?: Selection | undefined;
  publication: ReturnType<typeof useBuilderPublication>; organisationId: string;
  openProfile(id: string): void; workspace(): void; trace(id: string): void; scheduling(value: ScoutHandoff): void };
const needs = { knowledge: "Published knowledge", investigation: "Verified AWS Lambda resources", monitoring: "Consent-backed monitoring target", repository: "Verified GitHub repository" };
export default function AgentBuilder(props: Props) {
  const { client, ws } = props;
  const list = useCurrentRead(["builder-versions",ws],true,signal => client.listAgentTemplates(ws,signal));
  const [choice, select] = useState<Selection | null>(props.initial ?? null);
  const { unresolved } = props.publication;
  const [saved, setSaved] = useState<Receipt | null>(null);
  const generation = list.data?.generation;
  const offered = list.data?.versions.find(v => choice && samePin(v,choice) && v.configurable && v.supported);
  const [notice, setNotice] = useState("");
  if (choice && list.data && (!offered || choice.generation !== generation)) {
    select(null); setNotice("That template version is unavailable. Choose a current version to start again.");
  }
  if (saved && generation && saved.generation !== generation) setSaved(null);
  const valid = useLatestCheck(() => list.isCurrent() && !!offered && choice?.generation === generation);
  if (!list.data) return <p role="status">{list.error ? "Template discovery is unavailable. Check your workspace access." : "Checking workspace access…"}</p>;
  if (unresolved && unresolved.generation === generation) return <article className="card stack"><h2>Creation unconfirmed</h2>
    <p role="alert">The profile may already exist. Inspect workspace agents and their version histories for {unresolved.id} v{unresolved.version} before starting another creation.</p>
    <button onClick={props.workspace}>Inspect workspace agents</button>
    <button className="secondary" onClick={() => {
      if (list.isCurrent()) { select(null); props.publication.settle(unresolved, false); }
    }}>I have reconciled this attempt. Start a new creation</button></article>;
  if (saved && saved.generation === generation) return <CreatedAgent {...props} saved={saved}/>;
  if (choice && offered) return <SelectedTemplate key={JSON.stringify(choice)} {...props} choice={choice} valid={valid}
    back={() => select(null)} saved={setSaved}/>;
  const groups = new Map<string, typeof list.data.versions>();
  for (const v of list.data.versions) groups.set(v.id, [...(groups.get(v.id) ?? []), v]);
  return <section className="stack"><header><h2>Create an agent</h2><p aria-label="Builder progress">Step 1 · Choose a template</p></header>
    {notice && <p role="alert">{notice}</p>}{!groups.size && <p>No templates are available in this workspace.</p>}
    <div className="panel-grid">{Array.from(groups, ([id,versions]) => <article key={id} className="card stack"><h3>{versions[0]!.name}</h3>
      {versions.map(v => <section key={v.version}><p>{v.description}</p><p>Version {v.version} · {modeLabel(v.executionMode)}</p>
        <p>Requires {needs[v.kind].toLowerCase()}.</p>
        {v.configurable && v.supported ? <button onClick={() => list.isCurrent() && select({id:v.id,version:v.version,generation:list.data!.generation})}>
          Choose {v.name} v{v.version}</button> : <p>{v.missing.map(m => dependencies[m]).join(". ") || "You can inspect this template in Agent Catalog. Creation is unavailable."}</p>}
      </section>)}</article>)}</div></section>;
}

function SelectedTemplate(props: Props & { choice: Selection; valid(): boolean; back(): void; saved(r: Receipt): void }) {
  const { client, ws, choice } = props;
  const detail = useCurrentRead(["builder-definition",ws,String(choice.generation),keyOf(choice)],true,
    signal => client.getAgentTemplateVersion(ws,choice.id,choice.version,signal));
  const d = detail.data;
  const [unavailable, markUnavailable] = useState(false);
  const catalog = useCurrentRead(["builder-components",ws,String(choice.generation),keyOf(choice)],!!d && d.kind !== "monitoring",
    signal => client.getAgentCatalog(ws,signal));
  const options = useCurrentRead(["builder-monitoring",ws,String(choice.generation),keyOf(choice)],d?.kind === "monitoring",
    signal => client.getTriggerOptions(ws,signal));
  const ok = !!d && samePin(d,choice) && d.generation === choice.generation && d.configurable && d.supported && d.inputs.every(f => fieldTypes.has(f.type));
  if (!unavailable && ((d && !ok) || detail.isError)) markUnavailable(true);
  const valid = useLatestCheck(() => !unavailable && props.valid() && detail.isCurrent() && ok &&
    (d.kind === "monitoring" ? options.isCurrent() && options.data?.generation === choice.generation : catalog.isCurrent() && !!catalog.data?.mayCreate));
  if (unavailable || !ok || (d.kind === "monitoring" ? !options.data || options.data.generation !== choice.generation : !catalog.data?.mayCreate)) return <section>
    <button className="secondary" onClick={props.back}>Back to templates</button>
    <p role="status">{unavailable || detail.error || catalog.error || options.error || (d && !ok) ? "This exact version or one of its inputs is unavailable. Choose another template." : "Checking configuration access…"}</p></section>;
  if (d.kind === "monitoring") return <section className="stack"><button className="secondary" onClick={props.back}>Back to templates</button>
    <h2>{d.name} · Version {d.version}</h2><p aria-label="Builder progress">Step 2 of 3 · Configure and preview monitoring</p>
    <p>Preview the monitoring rule here. Scout scheduling owns activation and investigation follow-up.</p>
    <ScheduleForm client={client} ws={ws} options={options.data!} valid={valid} saved={() => {}} fields={d.inputs}
      preview={{id:d.id,version:d.version}} proceed={props.scheduling}/></section>;
  return <ProfileWizard client={client} ws={ws} d={d} catalog={catalog.data!} valid={valid} back={props.back}
    onSaved={props.saved} publication={props.publication} organisationId={props.organisationId}/>;
}

function CreatedAgent({ client, ws, mode, saved, openProfile, workspace, trace }: Props & { saved: Receipt }) {
  const [testing, test] = useState(false), [run, inspect] = useState<RunSummary | null>(null);
  const detail = useCurrentRead(["builder-saved",ws,String(saved.generation),saved.profileId,saved.versionId],true,
    signal => client.getProfileConfiguration(ws,saved.profileId,signal));
  const d = detail.data?.profile.id === saved.profileId ? detail.data : undefined;
  const v = d?.versions.find(v => v.id === saved.versionId && v.sourceTemplate && samePin(v.sourceTemplate,saved.template));
  const repository = saved.template.id === "github-repository-investigation";
  const investigator = d?.archetype === "investigator" && !repository;
  const aws = useCurrentRead(["builder-test-resources",ws,saved.versionId],testing && investigator,signal => client.discoverAwsConnectors(ws,signal));
  const targets = (aws.data ?? []).flatMap(c => c.resources.filter(r => v?.configuration?.connectorBindings.some(b =>
    b.connectorId === c.id && b.resourceIds.includes(r.providerResourceId) && b.regions?.includes(r.region) &&
    b.requiredCapabilities.every(cap => r.capabilities.some(value => value === cap))))
    .map(r => ({region:r.region,resource:r.providerResourceId})));
  const exact = !!v && saved.versionId === d?.profile.currentVersionId;
  const ready = exact && !!d?.effectiveReadiness.ready;
  const current = useLatestCheck(() => ready && detail.isCurrent() && (!investigator || aws.isCurrent()));
  return <section className="stack"><h2>Agent created</h2>
    {d && v ? <article className="card"><h3>{d.profile.name}</h3><p>Version {v.version} · {saved.template.id} v{saved.template.version}</p>
      <p>Profile ID · {d.profile.id}<br/>Saved version ID · {v.id}</p>
      <p role="status">{ready ? "Ready to test" : !exact ? "The current version changed. Open the agent to review its new version." : d.effectiveReadiness.issue || "Execution is unavailable with your current access."}</p>
      <div className="actions">{!testing && <button disabled={!ready} onClick={() => detail.isCurrent() && test(true)}>Test agent</button>}
        <button className="secondary" onClick={() => detail.isCurrent() && openProfile(saved.profileId)}>Open agent</button></div></article> :
      <p role="status">{detail.isLoading ? "Checking saved version…" : "Saved profile details are unavailable with current access."}</p>}
    <button className="quiet" onClick={workspace}>Return to Agent Workspace</button>
    {testing && ready && v && d && (d.archetype === "knowledge" || d.archetype === "investigator") && <>
      <p>{mode === "mock" ? "Browser replay · Synthetic responses." :
        mode === "live" && repository ? "Protected GitHub reads · Scripted decisions." : "Simulated graph · Scripted providers."}</p>
      {(!investigator || aws.data) && <Composer client={client} ws={ws} id={saved.profileId} kind={repository ? "repository" : d.archetype} targets={targets} started={inspect}
        test={{versionId:saved.versionId,ordinal:v.version,generation:saved.generation,current}}/>}</>}
    {run && v && d && <><button className="secondary" onClick={() => detail.isCurrent() && trace(run.id)}>Open execution record</button>
      <RunInspector key={run.id} client={client} ws={ws} mode={mode} initial={run}/></>}
  </section>;
}
