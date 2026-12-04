import { ConnectorRestrictions } from "./connector-restrictions";
import { ResourceGroupsPanel } from "./resource-groups";
import { useCurrentConnectorRead } from "./current-connector-read";
import { CredentialAccess, useCredentialDisclosure } from "./credential-access";
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { awsAccessProfile, awsRegions } from "@agentcontext/contracts";
import { ErrorMessage } from "./ui";
import ManagedAwsSetup from "./managed-aws-setup";

type Client = AgentContextApiClient;
type Workspace = Awaited<ReturnType<Client["listWorkspaces"]>>[number];
type Config = Awaited<ReturnType<Client["inspectManagedAwsConnector"]>>;
type Share = Parameters<Client["saveAwsWorkspaceShare"]>[1];
type ConnectorsProps = {
  client: Client; workspace: Workspace | undefined; workspaces: Workspace[]; orgAdmin: boolean; userId: string;
};

export default function AgentConnectors({ live, ...props }: ConnectorsProps & { live: boolean }) {
  if (live) return props.orgAdmin ? <ManagedAwsSetup client={props.client} simulated={false}/> : <p>No eligible AWS connectors.</p>;
  return <SimulatedConnectors {...props}/>;
}

function SimulatedConnectors({
  client,
  workspace,
  workspaces,
  orgAdmin,
  userId
}: ConnectorsProps) {
  const disclosure = useCredentialDisclosure();
  const qc = useQueryClient(),
    ws = workspace?.id ?? "";
  const [mode, setMode] = useState<"discovery" | "managed" | "independent" | "setup">(orgAdmin ? "managed" : "discovery");
  const [selected, setSelected] = useState(""),
    [name, setName] = useState(""),
    [account, setAccount] = useState(""),
    [regions, setRegions] = useState<Config["enabledRegions"]>(["eu-west-1"]);
  const [auth, setAuth] = useState<"workspace-role" | "temporary-session">("workspace-role");
  const independent = mode === "independent",
    managed = mode === "managed";
  const canIndependent =
    workspace?.type === "agent" &&
    workspace.connectorAccessMode === "independent" &&
    workspace.access.permissions.includes("connector:update");
  const mayManage = (managed && orgAdmin) || (independent && !!canIndependent);
  const blocked = independent && !workspace?.access.independentConnectorsAllowed;
  const member = workspace?.type === "agent" && workspace.access.canAccessResources;
  const list = useCurrentConnectorRead(["aws-management", mode, ws], mayManage,
    () => managed ? client.listManagedAwsConnectors() : client.listIndependentAwsConfigurations(ws));
  const discovery = useCurrentConnectorRead(["binding-aws", "current", ws], !!member && mode === "discovery", () => client.discoverAwsConnectors(ws));
  const details = useCurrentConnectorRead(["aws-detail", mode, ws, selected], !!selected && mayManage,
    () => managed ? client.inspectManagedAwsConnector(selected) : client.inspectIndependentAwsConnector(ws, selected));
  const refresh = async () => {
    await Promise.all(
      ["aws-management", "aws-detail", "binding-aws", "profile-detail"].map((k) => qc.invalidateQueries({ queryKey: [k] }))
    );
  };
  const create = useMutation({
    mutationFn: () => {
      const settings = {
        name,
        accountId: account,
        partition: "aws" as const,
        enabledRegions: regions,
        accessProfile: awsAccessProfile
      };
      return managed
        ? client.createManagedAwsConnector(settings)
        : client.createIndependentAwsConnector(ws, { ...settings, authentication: auth });
    },
    onSuccess: async (result) => {
      setSelected(result.id);
      setName("");
      setAccount("");
      await refresh();
    }
  });
  return (
    <section>
      <h2>AWS connectors</h2>
      {workspace && <p>Workspace access mode · {workspace.connectorAccessMode}</p>}
      {member && workspace && <ResourceGroupsPanel ws={workspace.id} client={client}/>}
      {orgAdmin && <ConnectorRestrictions client={client}/>}
      <p>Simulated Lambda and CloudWatch access · {awsAccessProfile}</p>
      <div className="actions">
        {[
          [member, "discovery", "Workspace discovery"],
          [orgAdmin, "managed", "Managed administration"],
          [orgAdmin, "setup", "Guided AWS setup"],
          [canIndependent, "independent", "Independent setup"]
        ].map(
          ([ok, value, label]) =>
            ok && (
              <button
                aria-pressed={mode === value}
                className={mode === value ? "" : "secondary"}
                key={String(value)}
                onClick={() => {
                  setSelected("");
                  setMode(value as typeof mode);
                }}
              >
                {label}
              </button>
            )
        )}
      </div>
      {mode === "setup" && orgAdmin && <ManagedAwsSetup client={client} simulated/>}
      {mode === "discovery" &&
        (member ? (
          <>
            <h3>Shared or workspace-owned resources</h3>
            <p>Workspace mode · {workspace.connectorAccessMode}</p>
            <ErrorMessage error={discovery.error} />
            {discovery.isLoading && <p>Loading eligible resources…</p>}
            {!discovery.isError &&
              discovery.data?.map((c) => (
                <article className="card" key={c.id}>
                  <h3>{c.name}</h3>
                  {c.resources.map((r) => (
                    <p key={r.providerResourceId}>
                      {r.providerResourceId} · {r.region} · {r.capabilities.join(", ")}
                    </p>
                  ))}
                </article>
              ))}
            {!discovery.data?.length && <p>No eligible connectors.</p>}
          </>
        ) : (
          <p>Select an Agent Workspace where you are a member.</p>
        ))}
      {mayManage && (
        <>
          {blocked && <p className="notice">Organisation policy blocks Independent use.</p>}
          {!blocked && (
            <form
              className="card stack"
              onSubmit={(e) => {
                e.preventDefault();
                create.mutate();
              }}
            >
              <h3>Create {managed ? "Managed" : "Independent"} configuration</h3>
              <div className="panel-grid">
                <label>
                  Connector name
                  <input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
                </label>
                <label>
                  Synthetic account ID
                  <input
                    required
                    pattern="[0-9]{12}"
                    placeholder="000000000000"
                    value={account}
                    onChange={(e) => setAccount(e.target.value)}
                  />
                </label>
                {independent && (
                  <label>
                    Authentication
                    <select
                      value={auth}
                      onChange={(e) => setAuth(e.target.value === "temporary-session" ? "temporary-session" : "workspace-role")}
                    >
                      <option value="workspace-role">Workspace role</option>
                      <option value="temporary-session">Temporary session</option>
                    </select>
                  </label>
                )}
              </div>
              <fieldset>
                <legend>Enabled regions</legend>
                {awsRegions.map((r) => (
                  <label className="check" key={r}>
                    <input
                      type="checkbox"
                      checked={regions.includes(r)}
                      onChange={(e) => setRegions(e.target.checked ? [...regions, r] : regions.filter((v) => v !== r))}
                    />
                    {r}
                  </label>
                ))}
              </fieldset>
              <div>
                <button disabled={create.isPending || !regions.length}>Create synthetic connector</button>
              </div>
              <ErrorMessage error={create.error} />
            </form>
          )}
          <ErrorMessage error={list.error || details.error} />
          {list.isLoading && <p>Loading configurations…</p>}
          {!list.isError && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Configuration</th>
                    <th>Connection</th>
                    <th>Eligibility</th>
                  </tr>
                </thead>
                <tbody>
                  {list.data?.map((c) => (
                    <tr key={c.id}>
                      <td>
                        <button className="quiet" onClick={() => setSelected(c.id)}>
                          {c.name}
                        </button>
                      </td>
                      <td>{c.status}</td>
                      <td>{c.eligibility}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {list.data?.length === 0 && <p>No configurations.</p>}
            </div>
          )}
          {selected && member && details.data && (details.data.authentication === "temporary-session" ? details.data.createdBy === userId :
            managed ? orgAdmin : workspace?.access.permissions.includes("workspace:update")) &&
            <CredentialAccess disclosure={disclosure} ownerId={details.data.authentication === "temporary-session" ? userId : null}
              connectorOwner={managed ? "Organisation" : "Workspace"} key={ws + selected} client={client} workspaceId={ws} connectorId={selected} />}
          {selected && !details.isError && details.data && (
            <ConnectorDetails
              key={selected}
              config={details.data}
              client={client}
              ws={ws}
              managed={managed}
              blocked={blocked}
              workspaces={workspaces}
              refresh={refresh}
            />
          )}
        </>
      )}
    </section>
  );
}
function ConnectorDetails({
  config: c,
  client,
  ws,
  managed,
  blocked,
  workspaces,
  refresh
}: {
  config: Config;
  client: Client;
  ws: string;
  managed: boolean;
  blocked: boolean;
  workspaces: Workspace[];
  refresh: () => Promise<void>;
}) {
  type Op = Parameters<Client["operateManagedAwsConnector"]>[1];
  const [edit, setEdit] = useState(false),
    [name, setName] = useState(c.name),
    [regions, setRegions] = useState(c.enabledRegions),
    [base, setBase] = useState(c.accessRevision);
  const op = useMutation({
    mutationFn: (body: Op) =>
      managed ? client.operateManagedAwsConnector(c.id, body) : client.operateIndependentAwsConnector(ws, c.id, body),
    onSettled: refresh,
    onSuccess: () => setEdit(false)
  });
  return (
    <article className="card stack">
      <h3>
        {c.name} · {c.status}
      </h3>
      <p>
        {c.authentication} · account {c.accountId} · revision {c.accessRevision} · {c.enabledRegions.join(", ")}
      </p>
      <p>
        Verification · {c.verificationReason ?? "Pending setup"}
        {c.sessionExpiresAt !== null && " · Session expires " + new Date(c.sessionExpiresAt).toISOString()}
      </p>
      <details>
        <summary>Simulated setup information</summary>
        <p>
          {c.setup.expectedRoleArn} · {c.setup.stackName} · {c.setup.stackRegion} · template {c.setup.templateVersion}
        </p>
      </details>
      <div className="actions">
        {(["verify", "disconnect", "disable", "reactivate"] as const)
          .filter((v) => (v === "reactivate" ? c.status === "disabled" : c.status !== "disabled" && c.status !== "verifying"))
          .map((v) => (
            <button
              key={v}
              className={v === "verify" ? "" : "secondary"}
              disabled={blocked || op.isPending}
              onClick={() => {
                if (v === "verify" || window.confirm("Apply " + v + " to this connector?"))
                  op.mutate({ operation: v, expectedRevision: c.accessRevision });
              }}
            >
              {v === "verify"
                ? "Verify connector"
                : v === "reactivate"
                  ? "Reactivate"
                  : v === "disconnect"
                    ? "Disconnect"
                    : "Disable"}
            </button>
          ))}
        {!blocked && (
          <button
            className="secondary"
            onClick={() => {
              setEdit(true);
              setBase(c.accessRevision);
              setRegions(c.enabledRegions);
              setName(c.name);
            }}
          >
            Configure or renew
          </button>
        )}
      </div>
      {edit && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (window.confirm("Apply settings and require fresh verification?"))
              op.mutate({ operation: "configure", expectedRevision: base, settings: { name, enabledRegions: regions } });
          }}
        >
          <label>
            Configuration name
            <input required value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          {awsRegions.map((r) => (
            <label className="check" key={r}>
              <input
                type="checkbox"
                checked={regions.includes(r)}
                onChange={(e) => setRegions(e.target.checked ? [...regions, r] : regions.filter((v) => v !== r))}
              />
              {r}
            </label>
          ))}
          <button disabled={!regions.length}>Apply configuration</button>
        </form>
      )}
      <ErrorMessage error={op.error} />
      {op.isPending && <p role="status">Processing connector operation…</p>}
      {!!c.probes.length && (
        <details>
          <summary>Regional capability probes</summary>
          {c.probes.map((p) => (
            <p key={p.region + p.capability}>
              {p.region} · {p.capability} · {p.outcome} · {p.reason}
            </p>
          ))}
        </details>
      )}
      <h4>Verified inventory</h4>
      {c.inventory.length ? (
        c.inventory.map((r) => (
          <p key={r.providerResourceId}>
            {r.name} · {r.region} · {r.capabilities.join(", ")}
            <small>{r.providerResourceId}</small>
          </p>
        ))
      ) : (
        <p>No verified inventory available.</p>
      )}
      {managed && <ShareEditor client={client} config={c} workspaces={workspaces} refresh={refresh} />}
    </article>
  );
}
function ShareEditor({
  client,
  config,
  workspaces,
  refresh
}: {
  client: Client;
  config: Config;
  workspaces: Workspace[];
  refresh: () => Promise<void>;
}) {
  const [ws, setWs] = useState(""),
    [revision, setRevision] = useState(0),
    [rows, setRows] = useState<Extract<Share, { status: "active" }>["resources"]>([]);
  const [review, setReview] = useState(false);
  const visibleShares = config.shares.filter(share => !ws || share.workspaceId === ws);
  const change = (id: string) => {
    const s = config.shares.find((v) => v.workspaceId === id);
    setWs(id);
    setRevision(s?.revision ?? 0);
    setRows(s?.status === "active" ? s.resources : []);
    setReview(false);
  };
  const save = useMutation({
    mutationFn: (status: "active" | "revoked") =>
      client.saveAwsWorkspaceShare(
        config.id,
        status === "active"
          ? { workspaceId: ws, expectedRevision: revision, status, resources: rows }
          : { workspaceId: ws, expectedRevision: revision, status }
      ),
    onSettled: refresh,
    onSuccess: (s) => {
      setRevision(s.revision);
      setReview(false);
    }
  });
  return (
    <fieldset>
      <legend>Managed workspace share</legend>
      <label>
        Agent Workspace
        <select value={ws} onChange={(e) => change(e.target.value)}>
          <option value="">Select a workspace</option>
          {workspaces
            .filter((w) => w.type === "agent" && w.status === "active" && w.connectorAccessMode === "managed")
            .map((w) => (
              <option value={w.id} key={w.id}>
                {w.name}
              </option>
            ))}
        </select>
      </label>
      {ws && (
        <>
          {config.inventory.map((r) => (
            <fieldset key={r.providerResourceId}>
              <legend>
                {r.name} · {r.region}
              </legend>
              {r.capabilities.map((cap) => (
                <label className="check" key={cap}>
                  <input
                    type="checkbox"
                    checked={rows.some(
                      (row) =>
                        row.providerResourceId === r.providerResourceId &&
                        row.region === r.region &&
                        row.capabilities.includes(cap)
                    )}
                    onChange={(e) => {
                      const existing = rows.find(
                        (row) => row.providerResourceId === r.providerResourceId && row.region === r.region
                      );
                      const capabilities = e.target.checked
                        ? [...(existing?.capabilities ?? []), cap]
                        : (existing?.capabilities ?? []).filter((c) => c !== cap);
                      setRows([
                        ...rows.filter((row) => row !== existing),
                        ...(capabilities.length
                          ? [{ providerResourceId: r.providerResourceId, region: r.region, capabilities }]
                          : [])
                      ]);
                      setReview(false);
                    }}
                  />
                  {cap}
                </label>
              ))}
            </fieldset>
          ))}
          {review && (
            <p>{rows.map((r) => r.providerResourceId + " · " + r.region + " · " + r.capabilities.join(", ")).join(" / ")}</p>
          )}
          <div className="actions">
            <button
              disabled={!rows.length || config.status !== "connected" || save.isPending}
              onClick={() => (review ? save.mutate("active") : setReview(true))}
            >
              {review ? "Save AWS share" : "Review share"}
            </button>
            {config.shares.some((s) => s.workspaceId === ws && s.status === "active") && (
              <button
                className="secondary"
                onClick={() => {
                  if (window.confirm("Revoke this workspace share?")) save.mutate("revoked");
                }}
              >
                Revoke AWS share
              </button>
            )}
            <button className="quiet" onClick={() => change(ws)}>
              Reload share
            </button>
          </div>
        </>
      )}
      <ErrorMessage error={save.error} />
      {visibleShares.length > 0 && <div role="status">{visibleShares.map(share =>
        <p key={share.id}>Share {share.status} · revision {share.revision} · {workspaces.find(w => w.id === share.workspaceId)?.name ?? share.workspaceId}</p>
      )}</div>}
    </fieldset>
  );
}
