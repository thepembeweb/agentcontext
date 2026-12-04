import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { awsAccessProfile, awsSetupRegions, type AwsSetupConfiguration, type AwsSetupCreation, type AwsSetupMutation, type AwsSetupView } from "@agentcontext/contracts";
import { ErrorMessage } from "./ui";

type Client = AgentContextApiClient;
type Template = Awaited<ReturnType<Client["readManagedAwsTemplate"]>>;
const defaults: AwsSetupConfiguration = { name: "",enabledRegions: ["eu-west-1"],stackRegion: "eu-west-1",logFunctions: [] };
const progressLabels: Record<AwsSetupView["progress"], string> = {
  preparing: "Preparing setup",storage_unavailable: "Protected configuration unavailable",template_ready: "Customer deployment required",
  awaiting_verification: "Deployment acknowledged. Awaiting AWS verification.",disabled: "Disabled"
};

function SetupSettings({ initial, stackLocked = false, save, pending, children, label }: {
  initial: AwsSetupConfiguration; stackLocked?: boolean; save: (settings: AwsSetupConfiguration) => void;
  pending: boolean; children?: React.ReactNode; label: string;
}) {
  const [settings,setSettings] = useState(() => ({ name: initial.name,enabledRegions: initial.enabledRegions,
    stackRegion: initial.stackRegion,logFunctions: initial.logFunctions }));
  const [logs,setLogs] = useState(initial.logFunctions.join(", "));
  return <form className="card stack" onSubmit={event => {
    event.preventDefault();
    save({ ...settings,name: settings.name.trim(),logFunctions: logs.split(",").map(name => name.trim()).filter(Boolean) });
  }}>
    <label>Connection name<input maxLength={100} value={settings.name} onChange={event => setSettings({ ...settings,name: event.target.value })}/></label>
    {children}
    <label>CloudFormation stack region<select value={settings.stackRegion} disabled={stackLocked}
      onChange={event => setSettings({ ...settings,stackRegion: event.target.value as AwsSetupConfiguration["stackRegion"] })}>
      {awsSetupRegions.map(region => <option key={region}>{region}</option>)}
    </select></label>
    <fieldset><legend>Monitored regions</legend>{awsSetupRegions.map(region => <label className="check" key={region}>
      <input type="checkbox" checked={settings.enabledRegions.includes(region)} onChange={event => setSettings({ ...settings,
        enabledRegions: event.target.checked ? [...settings.enabledRegions,region] : settings.enabledRegions.filter(other => other !== region) })}/>{region}
    </label>)}</fieldset>
    <label>Optional logs access for exact Lambda function names<input value={logs} maxLength={528}
      onChange={event => setLogs(event.target.value)} placeholder="Comma-separated function names"/></label>
    <button disabled={pending || !settings.enabledRegions.length}>{label}</button>
  </form>;
}

export default function ManagedAwsSetup({ client, simulated }: { client: Client; simulated: boolean }) {
  const [after,setAfter] = useState<string>(), [account,setAccount] = useState(""), [selected,setSelected] = useState("");
  const receipt = useRef<{ fingerprint: string; id: string } | null>(null);
  const queryClient = useQueryClient();
  const list = useQuery({ queryKey: ["managed-aws-setups",after],queryFn: () => client.listManagedAwsSetups(after),retry: false });
  const details = useQuery({ queryKey: ["managed-aws-setup",selected],queryFn: () => client.inspectManagedAwsSetup(selected),enabled: !!selected,retry: false,
    refetchInterval: query => query.state.data?.verification?.state === "running" ? 2000 : false });
  async function refresh(setup: AwsSetupView) {
    queryClient.setQueryData(["managed-aws-setup",setup.id],setup);
    setSelected(setup.id);
    await queryClient.invalidateQueries({ queryKey: ["managed-aws-setups"] });
  }
  const create = useMutation({ mutationFn: (settings: AwsSetupConfiguration) => {
    const draft = { ...settings,name: settings.name || undefined,accountId: account,partition: "aws" as const,accessProfile: awsAccessProfile };
    const fingerprint = JSON.stringify(draft);
    if (receipt.current?.fingerprint !== fingerprint) receipt.current = { fingerprint,id: crypto.randomUUID() };
    const input: AwsSetupCreation = { ...draft,operationId: receipt.current.id };
    return client.createManagedAwsSetup(input);
  },onSuccess: refresh });
  return <section className="stack">
    <h2>{simulated ? "Simulated guided AWS setup" : "Managed AWS setup"}</h2>
    {simulated && <p>Use synthetic account details. The template is for rehearsal.</p>}
    <p>Lambda inventory and configuration, CloudWatch metrics, and optional logs for selected functions.</p>
    <p>Access profile · {awsAccessProfile}</p>
    <ErrorMessage error={list.error || details.error || create.error}/>
    {list.isPending && <p>Loading AWS setups…</p>}
    {list.data && <>
      <SetupSettings initial={defaults} save={settings => create.mutate(settings)} pending={create.isPending} label="Create pending setup">
        <label>AWS account ID<input required inputMode="numeric" pattern="[0-9]{12}" maxLength={12} value={account} onChange={event => setAccount(event.target.value)}/></label>
      </SetupSettings>
      <h3>Existing setups</h3>
      {list.data.items.length === 0 && <p>No setups on this page.</p>}
      <ul>{list.data.items.map(setup => <li key={setup.id}>
        <button type="button" className="quiet" onClick={() => setSelected(setup.id)}>{setup.name} · {setup.accountId}</button> {progressLabels[setup.progress]}
      </li>)}</ul>
      <div className="actions">
        {after && <button className="secondary" onClick={() => setAfter(undefined)}>First page</button>}
        {list.data.next && <button className="secondary" onClick={() => setAfter(list.data?.next ?? undefined)}>Next page</button>}
      </div>
    </>}
    {!details.error && details.data && <SetupDetails key={`${details.data.id}/${details.data.setupRevision}`} setup={details.data} client={client} refresh={refresh}/>}
  </section>;
}

function SetupDetails({ setup,client,refresh }: { setup: AwsSetupView; client: Client; refresh: (status: AwsSetupView) => Promise<void> }) {
  const [artifact,setArtifact] = useState<Template>(), [protectedValue,setProtectedValue] = useState<string>(), [error,setError] = useState<unknown>();
  const [editing,setEditing] = useState(false), [reading,setReading] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(),[]);
  useEffect(() => {
    if (!protectedValue) return;
    const clear = () => setProtectedValue(undefined);
    const hide = () => { if (document.hidden) clear(); };
    const timer = window.setTimeout(clear,30_000);
    document.addEventListener("visibilitychange",hide);
    window.addEventListener("pagehide",clear);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange",hide);
      window.removeEventListener("pagehide",clear);
    };
  },[protectedValue]);
  const verifyKey = useRef<string | null>(null);
  const expectedRevision = setup.setupRevision;
  const attempt = setup.verification;
  const change = useMutation({ mutationFn: (command: AwsSetupMutation) => client.changeManagedAwsSetup(setup.id,command),onSuccess: refresh,
    onError: async () => { try { await refresh(await client.inspectManagedAwsSetup(setup.id)); } catch { /* The normal error surface handles lost authority. */ } } });
  async function prepareTemplate() {
    setError(undefined);
    try { setArtifact(await client.readManagedAwsTemplate(setup.id,expectedRevision)); }
    catch (caught) { setError(caught); }
  }
  async function reveal() {
    if (!artifact) return;
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setReading(true);
    setError(undefined);
    try {
      const response = await client.readManagedAwsParameters(setup.id,expectedRevision,controller.signal);
      if (response.digest !== artifact.digest || response.setupRevision !== expectedRevision) throw new Error("Setup changed. Reload the template.");
      if (!controller.signal.aborted && !document.hidden) setProtectedValue(response.externalId);
    } catch (caught) { if (!controller.signal.aborted) setError(caught); }
    finally { if (!controller.signal.aborted) setReading(false); }
  }
  function download(template: Template) {
    const url = URL.createObjectURL(new Blob([template.template],{ type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${template.stackName}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url),1000);
  }
  const ready = setup.progress === "template_ready" || setup.progress === "awaiting_verification";
  return <section className="card stack">
    <h3>{setup.name}</h3>
    <p role="status">{change.isPending && change.variables?.operation === "verify" ? "Verification in progress" :
      setup.status === "disabled" || !attempt ? progressLabels[setup.progress] :
      attempt.requiresReverification ? "Configuration or authority changed. Verification required." :
      attempt.state === "verified" ? "Installation verified. Eligible for governed activation." :
      attempt.state === "running" ? "Verification in progress" :
      "Verification " + attempt.state + " · " + (attempt.evidence?.finding ?? "unavailable").replaceAll("_"," ")}</p>
    {attempt && setup.status !== "disabled" && <p>Live tool dispatch is unavailable. Workspace access requires a separate share.</p>}
    {attempt?.evidence?.identity && <p>Observed account {attempt.evidence.identity.accountId} · role ID <code>{attempt.evidence.identity.roleId}</code></p>}
    {attempt?.evidence?.regions.map(region => <section key={region.region}><h4>{region.region}</h4>
      <p>Discovery {region.discovery} · {region.resources.length} Lambda functions</p>
      <ul>{region.probes.map(probe => <li key={probe.capability}>{probe.capability} · {probe.finding.replaceAll("_"," ")}</li>)}</ul>
      <ul>{region.resources.map(resource => <li key={resource.providerResourceId}><code>{resource.name}</code> · {resource.capabilities.join(", ")}</li>)}</ul>
    </section>)}
    <dl><dt>Expected IAM role</dt><dd><code>{setup.expectedRoleArn}</code></dd>
      <dt>Stack</dt><dd>{setup.stackName} · {setup.stackRegion}</dd><dt>Monitored regions</dt><dd>{setup.enabledRegions.join(", ")}</dd></dl>
    <ErrorMessage error={error || change.error}/>
    {setup.status === "pending_setup" && <div className="actions">
      {setup.progress === "awaiting_verification" && <p>Verification checks the expected role with the stored, missing and incorrect External ID, then reads the selected regional capabilities.</p>}
      {setup.progress === "awaiting_verification" && <button disabled={change.isPending || attempt?.state === "running"} onClick={() => {
        verifyKey.current ??= crypto.randomUUID();
        change.mutate({ operation: "verify",expectedRevision,operationId: verifyKey.current });
      }}>{attempt ? "Retry verification" : "Verify installation"}</button>}
      {!ready && <button onClick={() => change.mutate({ operation: "resume",expectedRevision })} disabled={change.isPending}>Resume setup</button>}
      {ready && <button onClick={() => void prepareTemplate()}>Get deployment instructions</button>}
      <button className="secondary" onClick={() => { request.current?.abort(); setReading(false); setProtectedValue(undefined); setEditing(value => !value); }}>Edit setup</button>
      <button className="secondary" onClick={() => { request.current?.abort(); setReading(false); setProtectedValue(undefined); change.mutate({ operation: "disable",expectedRevision }); }} disabled={change.isPending}>Disable setup</button>
    </div>}
    {editing && setup.status === "pending_setup" && <SetupSettings initial={setup} stackLocked={!!artifact || setup.stackRegionLocked}
      label="Save setup" pending={change.isPending} save={settings => change.mutate({ operation: "configure",expectedRevision,
        settings: { ...settings,name: settings.name || setup.name } })}/>}
    {artifact && <>
      <h4>Deploy the IAM role</h4>
      <ol>
        <li>Sign in as an AWS administrator for account {artifact.accountId}. Select {artifact.stackRegion}.</li>
        <li>Upload the downloaded template to CloudFormation. Enter stack name <code>{artifact.stackName}</code>.</li>
        <li>Reveal the External ID and enter it in the CloudFormation <code>ExternalId</code> parameter.</li>
        <li>Acknowledge named IAM resources, submit the stack, and compare the <code>RoleArn</code> output with the expected role.</li>
      </ol>
      {artifact.mode === "live" && <a href={artifact.consoleUrl} target="_blank" rel="noreferrer">Open AWS CloudFormation</a>}
      <p>Template {artifact.templateVersion} · SHA-256 <code>{artifact.digest}</code></p>
      <div className="actions">
        <button className="secondary" onClick={() => download(artifact)}>Download reviewed template</button>
        <button className="secondary" disabled={reading} onClick={() => protectedValue ? setProtectedValue(undefined) : void reveal()}>
          {protectedValue ? "Hide External ID" : "Reveal External ID"}
        </button>
        {setup.progress === "template_ready" && <button disabled={change.isPending} onClick={() => {
          request.current?.abort(); setReading(false); setProtectedValue(undefined); change.mutate({ operation: "acknowledge",expectedRevision });
        }}>Acknowledge deployment</button>}
      </div>
      {protectedValue && <label>External ID<input value={protectedValue} autoComplete="off" spellCheck={false} readOnly onFocus={event => event.currentTarget.select()}/></label>}
    </>}
  </section>;
}
