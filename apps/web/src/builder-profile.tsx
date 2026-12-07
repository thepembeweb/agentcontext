import { useLayoutEffect, useRef, useState } from "react";
import { AgentContextApiError, type AgentContextApiClient } from "@agentcontext/api-client";
import { Capabilities, DetailField, capability, defaults, modeLabel, samePin, useLatestCheck, type Configuration, type Definition,
  type Receipt, type Validation } from "./builder-fields";
import { keyOf, type Catalog } from "./profile-editor";
import { useCurrentRead, protectedReadAgeMs } from "./current-connector-read";
import { ErrorMessage } from "./ui";
import { GroupPicker } from "./resource-groups";
import type { PublicationAttempt, useBuilderPublication } from "./builder-publication";

type Props = { client: AgentContextApiClient; ws: string; d: Definition; catalog: Catalog; valid(): boolean;
  back(): void; onSaved(receipt: Receipt): void; publication: ReturnType<typeof useBuilderPublication>; organisationId: string };
const steps = ["Agent details", "Capabilities", "Access scope", "Review and create"];
const functionName = (id: string) => id.split(":").at(-1);
const includesScope = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function ProfileWizard({ client, ws, d, catalog, valid, back, onSaved, publication, organisationId }: Props) {
  const [request, setRequest] = useState(() => defaults(d)), [step, setStep] = useState(0);
  const [review, setReview] = useState<Validation | null>(null), [error, setError] = useState("");
  const [phase, setPhase] = useState<"idle" | "checking" | "saving">("idle");
  const active = useRef<AbortController | null>(null);
  const pendingPublication = useRef<PublicationAttempt | null>(null);
  useLayoutEffect(() => () => {
    active.current?.abort();
    if (pendingPublication.current) publication.settle(pendingPublication.current, true);
  }, []);

  const { inputs } = request;
  const tools = [...d.requiredTools, ...request.optionalTools], skills = [...d.requiredSkills, ...request.optionalSkills];
  const caps = [...new Set(tools.flatMap(t => catalog.tools.find(row => samePin(row.definition,t))?.definition.connectorRequirement?.capabilities ?? []))];
  const needsAws = d.inputs.some(f => f.type === "aws-connector");
  const needsGitHub = d.kind === "repository";
  const repositories = useCurrentRead(["builder-github",ws,String(d.generation)], needsGitHub,
    signal => client.resourceLibrary(ws,signal));
  const githubChoices = (repositories.data?.choices ?? []).filter(row => row.member.provider === "github" && row.capabilities.includes("read"));
  const githubConnectors = new Map(githubChoices.map(row => [row.member.connectorId, row.connectorName]));
  const githubResources = githubChoices.filter(row => row.member.connectorId === inputs.connectorId);
  const selectedRepository = githubResources.find(row => row.member.providerResourceId === inputs.repositoryIds?.[0]);
  const needsKnowledge = tools.some(t => t.id === "search-published");
  const aws = useCurrentRead(["builder-inventory",ws,keyOf(d),String(d.generation),...tools.map(keyOf)], needsAws,
    signal => client.discoverAwsConnectors(ws,signal));
  const knowledge = useCurrentRead(["builder-knowledge",ws,keyOf(d),String(d.generation)], needsKnowledge,
    signal => client.getBindingOptions(ws,signal));
  const connectors = (aws.data ?? []).map(c => ({ ...c, resources:c.resources.filter(r => caps.every(cap => r.capabilities.some(v => v === cap))) }))
    .filter(c => c.resources.length);
  const connector = connectors.find(c => c.id === inputs.connectorId);
  const options = (knowledge.data ?? []).filter(o => o.searchable !== false && (!needsAws || o.scope.type !== "workspace"));
  const resources = inputs.resourceIds ?? [], scopes = inputs.knowledgeScopes ?? [];
  const selectedResources = connector?.resources.filter(r => resources.includes(r.providerResourceId)) ?? [];
  const selectedScopes = options.filter(o => scopes.some(s => includesScope(s,o.scope)));
  const resourceOK = (!needsAws || (!!resources.length && selectedResources.length === resources.length)) &&
    (!needsGitHub || !!selectedRepository);
  const scopeOK = !needsKnowledge || (!!scopes.length && selectedScopes.length === scopes.length);
  const skillOK = skills.every(s => catalog.skills.find(row => samePin(row.definition,s))?.definition.tools.every(t => tools.some(r => samePin(r,t))));
  const allowed = request.optionalTools.every(t => d.optionalTools.some(r => samePin(t,r))) &&
    request.optionalSkills.every(s => d.optionalSkills.some(r => samePin(s,r)));
  const current = useLatestCheck(() => valid() && resourceOK && scopeOK && skillOK && allowed &&
    (!needsAws || aws.isCurrent()) && (!needsGitHub || repositories.isCurrent()) && (!needsKnowledge || knowledge.isCurrent()));
  const changed = (next: Configuration) => {
    if (phase === "saving") return;
    active.current?.abort();
    active.current = null;
    setPhase("idle"); setReview(null); setError(""); setRequest(next);
  };
  const update = (updates: Partial<Configuration["inputs"]>) => changed({ ...request, inputs: { ...inputs, ...updates } });
  const fingerprint = JSON.stringify([request, d.inputs, d.requiredTools, d.requiredSkills, d.optionalTools, d.optionalSkills,
    caps, resourceOK, scopeOK, skillOK]);
  useLayoutEffect(() => {
    setReview(null);
    if (active.current && !pendingPublication.current) {
      active.current.abort(); active.current = null; setPhase("idle");
    }
  }, [fingerprint]);
  const approved = !!review?.profile && review.readiness.compositionState === "valid" && review.readiness.compositionValid &&
    review.readiness.runtimeAvailable && review.readiness.connectorReady && !review.readiness.issues.length;
  async function submit(publish: boolean) {
    if (active.current || !current() || (publish && !approved)) return;
    const controller = new AbortController();
    active.current = controller;
    const attempt = publish ? { ...request.template, generation: d.generation } : null;
    pendingPublication.current = attempt;
    if (attempt) publication.begin(attempt);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(publish ? 15000 : protectedReadAgeMs)]);
    setPhase(publish ? "saving" : "checking"); setError(""); setReview(publish ? review : null);
    try {
      if (attempt) {
        const profile = await client.publishAgentProfile(ws,{ fromTemplate:request, profileId:null, expectedVersionId:null, expectedRevision:0 },signal);
        if (controller.signal.aborted) return;
        if (!current() || signal.aborted || profile.workspaceId !== ws || profile.organisationId !== organisationId || !profile.currentVersionId)
          throw new Error("Receipt unavailable");
        publication.settle(attempt, false);
        onSaved({ profileId:profile.id, versionId:profile.currentVersionId, template:request.template, generation:d.generation });
      } else {
        const result = await client.validateAgentTemplate(ws,request,signal);
        if (signal.aborted || !current() || !samePin(result.template,d) || result.generation !== d.generation)
          throw new Error("Access changed. Review the current choices and validate again.");
        setReview(result);
      }
      setPhase("idle");
    } catch (err) {
      if (controller.signal.aborted) return;
      setReview(null);
      const declined = !signal.aborted && err instanceof AgentContextApiError &&
        (!attempt || err.details.details?.publicationOutcome === "rejected");
      if (attempt) publication.settle(attempt, !declined);
      setPhase("idle");
      setError(declined ? err.details.message : publish ? "" : "Validation unavailable. Review your access and try again.");
    } finally { if (active.current === controller) { active.current = null; pendingPublication.current = null; } }
  }
  const frozen = phase === "saving";
  return <section className="stack"><h2>{d.name} · Version {d.version}</h2>
    <p aria-label="Builder progress" role="status">Step {step + 2} of 5 · {steps[step]}</p>
    <form className="stack" onSubmit={e => { e.preventDefault();
      if (step < 3) setStep(step + 1); else void submit(false);
    }}>
      {step === 0 && <fieldset className="card stack"><legend>Agent details</legend>
        {d.inputs.map(f => <DetailField key={f.key} field={f} inputs={inputs} update={update}/>)}</fieldset>}
      {step === 1 && <Capabilities d={d} catalog={catalog} request={request} change={changed}/>}
      {step === 1 && !skillOK && <p role="alert">Enable the capabilities required by the selected skill, or clear that skill.</p>}
      {step === 2 && <>{d.inputs.map(f => {
        if (f.type === "github-connector") return <label key={f.key}>{f.label} (required)
          <select required value={githubConnectors.has(inputs.connectorId ?? "") ? inputs.connectorId : ""}
            onChange={e => update({ connectorId: e.target.value, repositoryIds: undefined })}>
            <option value="">Select a connector</option>{[...githubConnectors].map(([id, name]) =>
              <option key={id} value={id}>{name}</option>)}</select></label>;
        if (f.type === "github-repositories") return <label key={f.key}>{f.label} (required)
          <select required disabled={!githubResources.length} value={selectedRepository?.member.providerResourceId ?? ""}
            onChange={e => update({ repositoryIds: e.target.value ? [e.target.value] : undefined })}>
            <option value="">Select a repository</option>{githubResources.map(row =>
              <option key={row.member.providerResourceId} value={row.member.providerResourceId}>{row.name} · {row.member.providerResourceId}</option>)}</select></label>;
        if (f.type === "aws-connector") return <label key={f.key}>{f.label} {f.required && "(required)"}
          <select required={f.required} value={connector?.id ?? ""} onChange={e => update({ connectorId:e.target.value, resourceIds:[] })}>
            <option value="">Select a connector</option>{connectors.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
          {!connectors.length && <small>{aws.isLoading ? "Loading connectors…" : "No eligible connector currently supports these capabilities."}</small>}</label>;
        if (f.type === "lambda-resources") return <fieldset className="card" key={f.key} aria-describedby={!resources.length && connector ? "resource-help" : undefined}><legend>{f.label} {f.required && "(required)"}</legend>
          {!connector && <p>Select an eligible connector first.</p>}
          {connector && <GroupPicker key={connector.id} ws={ws} client={client} multiple limit={f.maxItems} compatible={r => r.member.provider === "aws" &&
            r.member.connectorId === connector.id && connector.resources.some(s => s.providerResourceId === r.member.providerResourceId && s.region === r.member.region)}
            apply={rows => { if (rows.length <= f.maxItems) update({ resourceIds: rows.map(r => r.member.providerResourceId) }); }}/>}
          {connector?.resources.map(r => <label className="check" key={r.providerResourceId}><input type="checkbox"
            checked={resources.includes(r.providerResourceId)} disabled={!resources.includes(r.providerResourceId) && resources.length >= f.maxItems}
            onChange={e => update({ resourceIds:e.target.checked ? [...resources,r.providerResourceId] : resources.filter(id => id !== r.providerResourceId) })}/>
            {functionName(r.providerResourceId)} · {r.region}</label>)}
          {connector && !resources.length && <p id="resource-help">Choose at least one function.</p>}</fieldset>;
        if (f.type === "knowledge-scopes" && needsKnowledge) return <fieldset className="card" key={f.key} aria-describedby={!scopes.length ? "knowledge-help" : undefined}><legend>{f.label} (required)</legend>
          {!options.length && <p>{knowledge.isLoading ? "Loading published knowledge…" : "No eligible published knowledge is available."}</p>}
          {options.map(o => { const checked = scopes.some(s => includesScope(s,o.scope));
            return <label className="check" key={JSON.stringify(o.scope)}><input type="checkbox" checked={checked}
              disabled={!checked && scopes.length >= f.maxItems} onChange={e => update({ knowledgeScopes:e.target.checked ?
                [...scopes,o.scope] : scopes.filter(s => !includesScope(s,o.scope)) })}/>{o.label} · {o.scope.type}</label>;
          })}{!scopes.length && <p id="knowledge-help">Choose at least one source of published knowledge.</p>}</fieldset>;
        return null;
      })}
      {(resources.length > selectedResources.length || scopes.length > selectedScopes.length) && <p role="alert">A selected resource is no longer available.{" "}
        <button type="button" onClick={() => update({ ...(needsAws && {resourceIds:selectedResources.map(r => r.providerResourceId)}),
          ...(needsKnowledge && {knowledgeScopes:selectedScopes.map(o => o.scope)}) })}>Clear unavailable choices</button></p>}
      <ErrorMessage error={aws.error ?? repositories.error ?? knowledge.error}/></>}
      {step === 3 && <article className="card stack"><h3>Review and create</h3><dl className="details">
        {[
          ["Agent name",inputs.name], ["Description",inputs.description || "None"], ["Template",d.name + " · Version " + d.version],
          ["Execution",modeLabel(d.executionMode)], ...(needsAws ? [["AWS connector",connector?.name ?? "Unavailable"],
            ["Lambda functions",selectedResources.map(r => functionName(r.providerResourceId) + " · " + r.region).join(", ") || "Unavailable"]] : []),
          ...(needsGitHub ? [["Repository", selectedRepository?.name ?? "Unavailable"]] : []),
          ...(needsKnowledge ? [["Published knowledge",selectedScopes.map(o => o.label).join(", ") || "Unavailable"]] : []),
          ["Included capabilities",[...d.requiredTools,...d.requiredSkills].map(r => capability(r,catalog)).join(", ")],
          ["Optional capabilities",[...request.optionalTools,...request.optionalSkills].map(r => capability(r,catalog)).join(", ") || "None"],
          ["Maximum response length",String(inputs.maxOutputTokens ?? d.inputs.find(f => f.type === "integer")?.defaultValue) + " tokens"]
        ].map(([label,value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
        <p>The agent uses only authorised resources. Each run checks your permissions and tool policies. Operations requiring approval still need approval, and a validated agent can encounter a denied operation during a run.</p>
        <details><summary>Technical composition and limits</summary><p>{[d.archetype,...(d.graph ? [d.graph] : []),...tools,...skills].map(keyOf).join(" · ")}</p>
          <p>Up to {d.defaults?.executionLimits.maxSteps} steps and {d.defaults?.executionLimits.maxToolInvocations} tool calls per execution.</p></details>
        <p role="status">{phase === "checking" ? "Checking configuration…" : frozen ? "Creating agent…" : approved ? "Configuration validated" : "Validation required"}</p>
        {review && <p>Configuration {review.readiness.compositionState} · Runtime {review.readiness.runtimeAvailable ? "available" : "unavailable"} · Resource access {review.readiness.connectorReady ? "ready" : "unavailable"} · Your execution access {review.readiness.principalEligible ? "eligible" : "restricted"}</p>}
        {review?.readiness.issues.map((i,n) => <p role="alert" key={n}>{i.message}</p>)}
        {(!resourceOK || !scopeOK || !skillOK) && <p role="alert">Access has changed. Review the capabilities and access scope.</p>}
      </article>}
      {error && <p role="alert">{error}</p>}
      <div className="actions"><button type="button" className="secondary" disabled={frozen} onClick={() => {
        if (phase === "checking") changed(request);
        if (step === 0) back(); else setStep(step - 1);
      }}>Back</button>
      {step < 3 ? <button disabled={(step === 0 && !inputs.name?.trim()) || (step === 1 && !skillOK) || (step === 2 && (!resourceOK || !scopeOK))}>Continue</button> :
        <><button disabled={phase !== "idle" || !scopeOK || !resourceOK}>Validate configuration</button>
        <button type="button" disabled={!approved || phase !== "idle" || !scopeOK || !resourceOK || !skillOK || !allowed} onClick={() => void submit(true)}>Create agent</button></>}
      </div>
    </form></section>;
}
