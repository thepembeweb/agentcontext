import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { useCurrentRead } from "./current-connector-read";
import { TemplateLibrary } from "./template-library";
import { ProfileEditor, Readiness, keyOf, type Catalog, type Detail } from "./profile-editor";
import { ErrorMessage } from "./ui";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];
type Entry = Catalog["archetypes"][number];
type Version = NonNullable<Detail["versions"][number]["configuration"]>;
function composition({
  id: _id,
  agentProfileId: _profile,
  version: _ordinal,
  createdAt: _at,
  createdBy: _by,
  ...value
}: Version) {
  return value;
}
export default function ManagementPages({
  client,
  workspace,
  page,
  profileId,
  execute,
  openScouts,
  guided,
  authorSkill,
  teachAgent,
  back
}: {
  client: AgentContextApiClient;
  workspace?: Workspace | undefined;
  page: string;
  profileId?: string;
  execute?:(id:string)=>void;
  openScouts?: () => void;
  teachAgent?(id: string): void;
  authorSkill?(base: import("./builder-fields").Pin | null): void;
  guided?(v: import("./builder-fields").Selection): void;
  back?: () => void;
}) {
  const ws = workspace?.id ?? "",
    qc = useQueryClient();
  const allowed = workspace?.type === "agent" && workspace.access.canAccessResources;
  const generalCatalog = useQuery({
    queryKey: ["management", ws],
    queryFn: () => client.getAgentCatalog(ws),
    enabled: !!allowed && page !== "Skills",
    refetchInterval: 10000
  });
  const skillCatalog = useCurrentRead(["management", ws, "skill-library"], !!allowed && page === "Skills",
    signal => client.getAgentCatalog(ws, signal));
  const catalog = page === "Skills" ? skillCatalog : generalCatalog;
  const [selected, setSelected] = useState<string | null>(profileId ?? null);
  const detail = useQuery({
    queryKey: ["profile-detail", ws, selected],
    queryFn: () => client.getProfileConfiguration(ws, selected!),
    enabled: !!selected && !!allowed,
    refetchInterval: 10000
  });
  const [edit, setEdit] = useState<{ entry: Entry; version?: Version } | null>(null);
  const [pendingSelection, setPendingSelection] = useState<{
    profile: string;
    version: string;
    revision: number;
    choice: string;
  } | null>(null);
  const [success, setSuccess] = useState("");
  const d = detail.data;
  const refresh = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["management"] }),
      qc.invalidateQueries({ queryKey: ["profile-detail"] }),
      qc.invalidateQueries({ queryKey: ["agents"] })
    ]);
  };
  const lifecycle = useMutation({
    mutationFn: () =>
      client.changeAgentLifecycle(ws, selected!, {
        expectedVersionId: d!.profile.currentVersionId!,
        expectedRevision: d!.revision,
        status: d!.profile.status === "active" ? "disabled" : "active"
      }),
    onSettled: refresh,
    onSuccess: () => setSuccess("Profile availability updated.")
  });
  const preference = useMutation({
    mutationFn: () => {
      if (!pendingSelection || pendingSelection.profile !== selected)
        throw new Error("Choose a personal skill or the shared defaults.");
      const skill = catalog.data?.skills.find((s) => keyOf(s.definition) === pendingSelection.choice)?.definition;
      if (pendingSelection.choice && !skill) throw new Error("This skill is unavailable. Review the selection.");
      return client.selectPrivateSkill(ws, selected!, {
        expectedVersionId: pendingSelection.version,
        expectedRevision: pendingSelection.revision,
        skill: skill ? { id: skill.id, version: skill.version } : null
      });
    },
    onSettled: refresh,
    onSuccess: () => {
      setPendingSelection(null);
      setSuccess("Personal selection saved.");
    }
  });
  if (!allowed) return <p>Select an Agent Workspace where you are a member.</p>;
  if (catalog.isError || (selected && detail.isError))
    return (
      <section>
        <ErrorMessage error={catalog.error || detail.error} />
        <button
          onClick={() => {
            void refresh();
          }}
        >
          Refresh configuration
        </button>
        {back && (
          <button className="quiet" onClick={back}>
            Back to agents
          </button>
        )}
      </section>
    );
  if (!catalog.data || (selected && !d)) return <p>Loading management information…</p>;
  const data = catalog.data;
  const latestSkills = new Map<string, Catalog["skills"][number]["definition"]>();
  for (const { definition } of data.skills) {
    if ((latestSkills.get(definition.id)?.version ?? 0) < definition.version) latestSkills.set(definition.id, definition);
  }
  const editableEntry =
    edit && data.archetypes.find((e) => keyOf(e.definition) === keyOf(edit.entry.definition) && e.template);
  const mayEdit = selected
    ? d?.canEdit && (!edit?.version || d.versions.some((v) => v.id === edit.version?.id && v.configuration))
    : data.mayCreate;
  if (edit && editableEntry && mayEdit)
    return (
      <ProfileEditor
        client={client}
        ws={ws}
        catalog={data}
        entry={editableEntry}
        detail={d}
        connectorMode={workspace?.connectorAccessMode}
        initial={edit.version && composition(edit.version)}
        onCancel={() => setEdit(null)}
        onDone={(id) => {
          setSelected(id);
          setEdit(null);
          setSuccess("Profile version saved.");
        }}
      />
    );
  if (selected && d) {
    const currentVersion = d.versions.find(v => v.id === d.profile.currentVersionId);
    const current = currentVersion?.configuration;
    const repository = currentVersion?.sourceTemplate?.id === "github-repository-investigation";
    const currentEntry = data.archetypes.find(
      (x) =>
        x.template && (current ? keyOf(x.definition) === keyOf(current.archetype) :
          repository ? x.definition.graph.id === "graph-investigator" && x.definition.graph.version === 1 :
          x.definition.category === d.archetype && x.template.modelConfiguration.outputSchema?.id !== "schema-github-fixture-investigation")
    );
    return (
      <section>
        <div className="page-heading">
          <div>
            <h2>{d.profile.name}</h2>
            <p>{d.profile.description}</p>
          </div>
          <button
            className="secondary"
            onClick={() => {
              setSelected(null);
              back?.();
            }}
          >
            Back to {back ? "agents" : "catalog"}
          </button>
        </div>
        {success && <p role="status">{success}</p>}
        <p>
          {d.profile.status} ·{" "}
          {d.profile.currentVersionId
            ? "current version " + d.versions.find((v) => v.id === d.profile.currentVersionId)?.version
            : "No version published yet"}{" "}
          · {d.canEdit ? "Configuration editor" : "Read-only access"}
        </p>
        <article className="card">
          <h3>Current readiness</h3>
          {execute && d.effectiveReadiness.ready && <button onClick={()=>execute(d.profile.id)}>Execute agent</button>}
          {teachAgent && data.mayEditSkills && current?.archetype.version === 2 && ["investigator","knowledge"].includes(current.archetype.id) &&
            <button className="secondary" onClick={() => teachAgent(d.profile.id)}>Teach this agent a task</button>}
          <Readiness value={d.readiness} />
          <p>Effective execution readiness · {d.effectiveReadiness.ready ? "Ready" : "Unavailable"}</p>
          {d.effectiveReadiness.issue && <p role="alert">{d.effectiveReadiness.issue}</p>}
          {d.canEdit && currentEntry?.template && (
            <button onClick={() => setEdit(current ? { entry: currentEntry, version: current } : { entry: currentEntry })}>
              {current
                ? "Edit configuration"
                : d.versions.length
                  ? "Review replacement configuration"
                  : "Configure first version"}
            </button>
          )}
          {d.canEdit && d.profile.currentVersionId && (
            <button
              className="quiet"
              disabled={lifecycle.isPending}
              onClick={() => {
                if (window.confirm("Change availability for new executions?")) lifecycle.mutate();
              }}
            >
              {d.profile.status === "active" ? "Disable profile" : "Activate profile"}
            </button>
          )}
          <ErrorMessage error={lifecycle.error} />
        </article>
        {d.canSelectPrivate && d.profile.currentVersionId && (
          <article className="card">
            <h3>My skill selection</h3>
            <p>
              Only your new executions use this selection. Current selection ·{" "}
              {d.privateSelection
                ? keyOf(d.privateSelection)
                : d.effectiveReadiness.selectionStatus === "none"
                  ? "Profile defaults"
                  : "Unavailable personal selection"}
            </p>
            <label>
              Personal skill
              <select
                value={
                  pendingSelection?.profile === selected
                    ? pendingSelection?.choice
                    : d.privateSelection
                      ? keyOf(d.privateSelection)
                      : d.effectiveReadiness.selectionStatus === "none"
                        ? ""
                        : "unavailable"
                }
                onChange={(e) =>
                  setPendingSelection({
                    profile: selected,
                    version: d.profile.currentVersionId!,
                    revision: d.selectionRevision,
                    choice: e.target.value
                  })
                }
              >
                {d.effectiveReadiness.selectionStatus === "unavailable" && (
                  <option disabled value={d.privateSelection ? keyOf(d.privateSelection) : "unavailable"}>
                    Unavailable saved skill
                  </option>
                )}
                {d.effectiveReadiness.selectionStatus === "incompatible" && d.privateSelection && (
                  <option disabled value={keyOf(d.privateSelection)}>
                    Incompatible saved skill
                  </option>
                )}
                <option value="">Use shared configuration</option>
                {data.skills
                  .filter(
                    (s) =>
                      s.definition.scope.type === "user" &&
                      s.definition.status === "active" &&
                      latestSkills.get(s.definition.id)?.status === "active" &&
                      !(
                        d.effectiveReadiness.selectionStatus === "incompatible" &&
                        d.privateSelection &&
                        keyOf(s.definition) === keyOf(d.privateSelection)
                      ) &&
                      current &&
                      s.definition.tools.every((t) => current.tools.some((b) => keyOf(b.tool) === keyOf(t)))
                  )
                  .map((s) => (
                    <option key={keyOf(s.definition)} value={keyOf(s.definition)}>
                      {s.definition.name} v{s.definition.version}
                    </option>
                  ))}
              </select>
            </label>
            <button
              disabled={pendingSelection?.profile !== selected || preference.isPending}
              onClick={() => preference.mutate()}
            >
              Save my selection
            </button>
            <ErrorMessage error={preference.error} />
          </article>
        )}
        <article className="card">
          <h3>Version history</h3>
          {d.versions.map((v) => (
            <details key={v.id}>
              <summary>
                Version {v.version}
                {v.id === d.profile.currentVersionId ? " · Current" : ""}
              </summary>
              <p>
                {v.createdAt} · {v.createdBy} · {v.id}
              </p>
              {v.configuration ? (
                <>
                  <p>
                    {keyOf(v.configuration.archetype)} · {v.configuration.skills.map(keyOf).join(", ")}
                  </p>
                  {v.sourceTemplate && <p>Source template · {keyOf(v.sourceTemplate)}</p>}
                  <p>{v.configuration.tools.map((b) => keyOf(b.tool)).join(" · ")}</p>
                  <p>
                    Changed fields ·{" "}
                    {Object.keys(composition(v.configuration))
                      .filter((k) => {
                        const prior = d.versions.find((p) => p.version === v.version - 1)?.configuration;
                        return (
                          !prior ||
                          JSON.stringify(composition(prior)[k as keyof ReturnType<typeof composition>]) !==
                            JSON.stringify(composition(v.configuration!)[k as keyof ReturnType<typeof composition>])
                        );
                      })
                      .join(", ") || "None"}
                  </p>
                  <pre className="config-json">{JSON.stringify(composition(v.configuration), null, 2)}</pre>
                  {d.canEdit && v.id !== d.profile.currentVersionId && (
                    <button
                      className="secondary"
                      onClick={() => {
                        const entry = data.archetypes.find((e) => keyOf(e.definition) === keyOf(v.configuration!.archetype));
                        if (entry?.template) setEdit({ entry, version: v.configuration! });
                      }}
                    >
                      Review as new version
                    </button>
                  )}
                </>
              ) : (
                <p>Configuration details unavailable with current resource access.</p>
              )}
            </details>
          ))}
        </article>
      </section>
    );
  }
  if (page === "Skills") return <SkillLibrary authorSkill={authorSkill} client={client} ws={ws} catalog={data} refresh={refresh} />;
  if (page === "Tools")
    return (
      <section>
        <h2>Tool catalog</h2>
        <p>Exact registrations and permissions in {workspace.name}.</p>
        <div className="panel-grid">
          {data.tools.map(({ definition: t, registered, canExecute }) => (
            <article className="card" key={keyOf(t)}>
              <h3>
                {t.name} v{t.version}
              </h3>
              <p>{t.description}</p>
              <p>
                {registered ? "Registered" : "Metadata only"} ·{" "}
                {canExecute ? "Execution permission granted" : "Execution permission unavailable"}
              </p>
              <dl className="details">
                {[
                  ["Tool", keyOf(t)],
                  ["Effect", t.sideEffect],
                  ["Capabilities", t.capabilities.join(", ")],
                  ["Connector", t.connectorRequirement?.capabilities.join(", ") || "Internal"],
                  ["Timeout", t.timeoutMs + " ms"],
                  ["Attempt ceiling", t.maxAttempts],
                  ["Input", keyOf(t.inputSchema)],
                  ["Output", keyOf(t.outputSchema)]
                ].map(([a, b]) => (
                  <div key={a}>
                    <dt>{a}</dt>
                    <dd>{b}</dd>
                  </div>
                ))}
              </dl>
            </article>
          ))}
        </div>
      </section>
    );
  return (
    <section>
      <div className="page-heading">
        <div>
          <h2>Agent Catalog</h2>
          <p>Choose a versioned agent type for {workspace.name}.</p>
        </div>
      </div>
      <TemplateLibrary client={client} ws={ws} catalog={data} openScouts={openScouts} guided={guided}
        onDone={id => { setSelected(id); setSuccess("Profile version saved."); }} />
      {data.archetypes.filter(e => e.definition.category === "workflow" && e.template).map(entry =>
        <article className="card" key={keyOf(entry.definition)}><h3>{entry.template!.name}</h3><p>{entry.definition.description}</p>
          {data.mayCreate && <button onClick={() => setEdit({ entry })}>Configure {entry.template!.name}</button>}</article>)}
      <h3>Other definitions</h3>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Archetype</th>
              <th>Graph</th>
              <th>Availability</th>
            </tr>
          </thead>
          <tbody>
            {data.archetypes
              .filter((e) => !e.template && !(e.definition.id === "scout" && e.definition.version === 2))
              .map((e) => (
                <tr key={keyOf(e.definition)}>
                  <td>
                    {e.definition.name} v{e.definition.version}
                  </td>
                  <td>{keyOf(e.definition.graph)}</td>
                  <td>Configuration metadata only</td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
function SkillLibrary({
  authorSkill,
  client,
  ws,
  catalog,
  refresh
}: {
  client: AgentContextApiClient;
  ws: string;
  catalog: Catalog;
  authorSkill?: ((base: import("./builder-fields").Pin | null) => void) | undefined;
  refresh: () => Promise<void>;
}) {
  type Draft = Parameters<AgentContextApiClient["publishAgentSkill"]>[1];
  const blank: Draft = {
    skillId: null,
    expectedVersion: 0,
    scope: "user",
    name: "",
    description: "",
    instructions: "",
    tools: [],
    status: "active"
  };
  const [draft, setDraft] = useState<Draft | null>(null),
    [message, setMessage] = useState("");
  const save = useMutation({
    mutationFn: () => client.publishAgentSkill(ws, draft!),
    onSuccess: async (s) => {
      setDraft(null);
      setMessage(s.name + " version " + s.version + " saved.");
      await refresh();
    },
    onError: refresh
  });
  const edit = (patch: Partial<Draft>) => setDraft((v) => v && { ...v, ...patch });
  const allowed = !draft?.skillId || catalog.skills.some((s) => s.definition.id === draft.skillId && s.canEdit);
  return (
    <section>
      <div className="page-heading">
        <div>
          <h2>Skills</h2>
          <p>Shared instructions and your personal variants.</p>
        </div>
        {catalog.mayEditSkills && authorSkill && <button onClick={() => authorSkill(null)}>Create skill with AI</button>}
        {catalog.mayEditSkills && (
          <button
            onClick={() => {
              setDraft(blank);
              setMessage("");
            }}
          >
            New skill
          </button>
        )}
      </div>
      {message && <p role="status">{message}</p>}
      {draft && allowed && (
        <form
          className="card stack"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <h3>{draft.skillId ? "New skill version" : "Create skill"}</h3>
          <label>
            Skill name
            <input required value={draft.name} onChange={(e) => edit({ name: e.target.value })} />
          </label>
          <label>
            Skill scope
            <select
              value={draft.scope}
              disabled={!!draft.skillId}
              onChange={(e) => edit({ scope: e.target.value as Draft["scope"] })}
            >
              <option value="user">Personal</option>
              <option value="workspace">Workspace</option>
              {catalog.mayEditOrganisationSkills && <option value="organisation">Organisation</option>}
            </select>
          </label>
          <label>
            Description
            <input value={draft.description} onChange={(e) => edit({ description: e.target.value })} />
          </label>
          <label>
            Instructions
            <textarea
              maxLength={32000}
              required
              value={draft.instructions}
              onChange={(e) => edit({ instructions: e.target.value })}
            />
          </label>
          {draft.skillId && (
            <label>
              Version status
              <select
                value={draft.status}
                onChange={(e) => edit({ status: e.target.value === "disabled" ? "disabled" : "active" })}
              >
                <option>active</option>
                <option>disabled</option>
              </select>
            </label>
          )}
          <fieldset>
            <legend>Required tool versions</legend>
            {catalog.tools
              .filter((t) => t.registered)
              .map(({ definition: t }) => (
                <label className="check" key={keyOf(t)}>
                  <input
                    type="checkbox"
                    checked={draft.tools.some((r) => keyOf(r) === keyOf(t))}
                    onChange={(e) =>
                      edit({
                        tools: e.target.checked
                          ? [...draft.tools, { id: t.id, version: t.version }]
                          : draft.tools.filter((r) => keyOf(r) !== keyOf(t))
                      })
                    }
                  />
                  {keyOf(t)}
                </label>
              ))}
          </fieldset>
          <div className="actions">
            <button disabled={save.isPending}>Save skill version</button>
            <button type="button" className="quiet" onClick={() => setDraft(null)}>
              Cancel
            </button>
          </div>
          <ErrorMessage error={save.error} />
        </form>
      )}
      {!catalog.skills.length && <p>No skills are visible in this workspace.</p>}
      <div className="panel-grid">
        {catalog.skills.map(({ definition: s, canEdit }) => (
          <article className="card" key={keyOf(s)}>
            <h3>
              {s.name} v{s.version}
            </h3>
            <p>
              {s.scope.type === "user" ? "Personal" : s.scope.type} · {s.status}
            </p>
            <p>{s.description}</p>
            <details>
              <summary>Instructions and requirements</summary>
              <p>{s.instructions}</p>
              <p>Skill version · {keyOf(s)}</p>
              <p>{s.tools.map(keyOf).join(", ") || "No required tools"}</p>
            </details>
            {canEdit && s.scope.type === "user" && authorSkill &&
              <button className="secondary" onClick={() => authorSkill({id:s.id,version:s.version})}>Revise with AI</button>}
            {canEdit && !catalog.skills.some((row) => row.definition.id === s.id && row.definition.version > s.version) && (
              <button
                className="quiet"
                onClick={() =>
                  setDraft({
                    skillId: s.id,
                    scope: s.scope.type,
                    expectedVersion: s.version,
                    name: s.name,
                    description: s.description,
                    instructions: s.instructions,
                    tools: s.tools,
                    status: s.status,
                    inputSchema: s.inputSchema,
                    outputSchema: s.outputSchema
                  })
                }
              >
                Edit skill
              </button>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}
