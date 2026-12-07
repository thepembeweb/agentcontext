import { useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { useCurrentRead } from "./current-connector-read";
import { ErrorMessage } from "./ui";
import { githubRepositoryInvestigationSchema } from "@agentcontext/contracts/github-reads";
import { GroupPicker } from "./resource-groups";

export type Catalog = Awaited<ReturnType<AgentContextApiClient["getAgentCatalog"]>>;
export type Detail = Awaited<ReturnType<AgentContextApiClient["getProfileConfiguration"]>>;
type Proposal = Parameters<AgentContextApiClient["validateAgentProfile"]>[1];
type Composition = Proposal["composition"];
export const keyOf = (r: { id: string; version: number }) => r.id + "@" + r.version;
type Entry = Catalog["archetypes"][number];
const limitLabels = {
  maxSteps: "Graph steps",
  maxToolInvocations: "Tool invocations",
  maxDurationMs: "Duration (ms)",
  maxRetries: "Retries",
  maxTotalTokens: "Total tokens",
  maxCostUsdMicros: "Cost (USD microdollars)"
} as const;

export function ProfileEditor({
  client,
  ws,
  catalog,
  entry,
  source,
  detail,
  connectorMode,
  initial,
  onDone,
  onCancel
}: {
  client: AgentContextApiClient;
  ws: string;
  catalog: Catalog;
  entry: Entry;
  source?: Awaited<ReturnType<AgentContextApiClient["getAgentTemplateVersion"]>>;
  detail?: Detail | undefined;
  connectorMode?: "managed" | "independent" | undefined;
  initial?: Composition | undefined;
  onDone: (id: string) => void;
  onCancel: () => void;
}) {
  const template = entry.template!;
  const qc = useQueryClient();
  const [name, setName] = useState(detail?.profile.name ?? "");
  const [description, setDescription] = useState(detail?.profile.description ?? source?.inputs.find(f => f.key === "description")?.defaultValue ?? "");
  const [config, setConfig] = useState<Composition>(
    () =>
      initial ?? {
        archetype: { id: entry.definition.id, version: entry.definition.version },
        skills: template.defaultSkills,
        tools: template.requiredTools.map((tool) => ({ tool })),
        knowledgeScopes: [],
        connectorBindings: [],
        modelConfiguration: template.modelConfiguration,
        executionLimits: template.executionLimits,
        policyReferences: template.policyReferences
      }
  );
  // Keep the edit's original CAS token through background refreshes.
  const [expected] = useState({
    profileId: detail?.profile.id ?? null,
    expectedVersionId: detail?.profile.currentVersionId ?? null,
    expectedRevision: detail?.revision ?? 0
  });
  const repository = template.modelConfiguration.outputSchema?.id === githubRepositoryInvestigationSchema.id;
  const lambda = entry.definition.category === "investigator" && !repository;
  const github = useCurrentRead(["profile-github-inventory", ws], repository, signal => client.resourceLibrary(ws, signal));
  const githubChoices = (github.data?.choices ?? []).filter(row => row.member.provider === "github" && row.capabilities.includes("read"));
  const githubConnectors = new Map(githubChoices.map(row => [row.member.connectorId, row.connectorName]));
  const model = catalog.models.find(
    (m) => m.providerId === config.modelConfiguration.providerId && m.modelId === config.modelConfiguration.modelId
  );
  const aws = useCurrentRead(["binding-aws", ws], lambda, signal => client.discoverAwsConnectors(ws, signal));
  const scopes = useCurrentRead(["knowledge-options", ws], true, signal => client.getBindingOptions(ws, signal));
  const [connectorId, setConnector] = useState(initial?.connectorBindings[0]?.connectorId ?? "");
  const [resources, setResources] = useState<string[]>(initial?.connectorBindings[0]?.resourceIds ?? []);
  const githubResources = githubChoices.filter(row => row.member.connectorId === connectorId);
  const githubSelection = githubResources.find(row => row.member.providerResourceId === resources[0]);
  const connector = aws.isError ? undefined : aws.data?.find((c) => c.id === connectorId);
  const capabilities = [
    ...new Set(
      config.tools.flatMap(
        (b) =>
          catalog.tools.find((t) => keyOf(t.definition) === keyOf(b.tool))?.definition.connectorRequirement?.capabilities ?? []
      )
    )
  ];
  const hasKnowledge = config.tools.some((b) => b.tool.id === "search-published");
  const rows = connector?.resources.filter((r) => resources.includes(r.providerResourceId)) ?? [];
  const composition: Composition = {
    ...config,
    tools: config.tools.map(({ tool }) =>
      catalog.tools.find((t) => keyOf(t.definition) === keyOf(tool))?.definition.connectorRequirement
        ? { tool, connectorId: connectorId || undefined }
        : { tool }
    ),
    connectorBindings:
      repository && githubSelection && connectorMode ? [{ connectorId, mode: connectorMode, resourceIds: resources,
        requiredCapabilities: ["read"] }] : lambda && connectorId && resources.length
        ? [
            {
              connectorId,
              mode: connector?.mode ?? initial?.connectorBindings[0]?.mode ?? "managed",
              resourceIds: resources,
              regions: [...new Set(rows.map((r) => r.region))],
              requiredCapabilities: capabilities
            }
          ]
        : []
  };
  const proposal = { ...expected, name, description, composition };
  const [review, setReview] = useState<Awaited<ReturnType<AgentContextApiClient["validateAgentProfile"]>>>();
  const [reviewedInput, setReviewedInput] = useState("");
  const templateRequest = source && {
    template: { id: source.id, version: source.version }, generation: source.generation,
    inputs: { name, description, maxOutputTokens: config.modelConfiguration.maxOutputTokens,
      ...(repository ? { connectorId, repositoryIds: resources } : { knowledgeScopes: config.knowledgeScopes,
        ...(lambda && { connectorId, resourceIds: resources }) }) },
    optionalTools: config.tools.map(b => b.tool).filter(t => source.optionalTools.some(x => keyOf(x) === keyOf(t))),
    optionalSkills: config.skills.filter(t => source.optionalSkills.some(x => keyOf(x) === keyOf(t)))
  };
  const lifetime = useRef(new AbortController());
  useLayoutEffect(() => {
    const current = new AbortController();
    lifetime.current = current;
    return () => current.abort();
  }, []);
  const serial = JSON.stringify(templateRequest ?? proposal);
  const latestReview = useRef<string>("");
  const validated = review && reviewedInput === serial;
  const stale =
    !!detail && (detail.revision !== expected.expectedRevision || detail.profile.currentVersionId !== expected.expectedVersionId);
  const reload = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["management"] }),
      qc.invalidateQueries({ queryKey: ["binding-aws", ws] }),
      qc.invalidateQueries({ queryKey: ["profile-github-inventory", ws] }),
      qc.invalidateQueries({ queryKey: ["knowledge-options", ws] }),
      qc.invalidateQueries({ queryKey: ["profile-detail", ws] })
    ]);
  };
  const validate = useMutation({
    mutationFn: async (submitted: string) => {
      latestReview.current = submitted;
      const readiness = templateRequest ? (await client.validateAgentTemplate(ws, templateRequest, lifetime.current.signal)).readiness
        : await client.validateAgentProfile(ws, proposal);
      return { readiness, submitted };
    },
    onSuccess: ({ readiness, submitted }) => {
      if (lifetime.current.signal.aborted || submitted !== latestReview.current) return;
      setReview(readiness);
      setReviewedInput(submitted);
    },
    onError: reload
  });
  const save = useMutation({
    mutationFn: () => client.publishAgentProfile(ws, templateRequest ? { ...expected, fromTemplate: templateRequest } : proposal),
    onError: async () => {
      setReview(undefined);
      await reload();
    },
    onSuccess: async (p) => {
      await qc.invalidateQueries({ queryKey: ["agents"] });
      await reload();
      if (!lifetime.current.signal.aborted) onDone(p.id);
    }
  });
  const options = (scopes.isError ? [] : (scopes.data ?? [])).filter((o) => !lambda || o.scope.type !== "workspace");
  const eligibleScopes = config.knowledgeScopes.filter((s) =>
    options.some((o) => JSON.stringify(o.scope) === JSON.stringify(s) && o.searchable !== false)
  );
  const eligibleSkills = config.skills.filter((s) =>
    catalog.skills.some((row) => keyOf(row.definition) === keyOf(s) && row.definition.status === "active")
  );
  const eligibleTools = config.tools.filter((b) =>
    catalog.tools.some((row) => keyOf(row.definition) === keyOf(b.tool) && row.registered)
  );
  const inaccessible =
    (repository ? !githubSelection : resources.length !== rows.length) ||
    config.knowledgeScopes.length !== eligibleScopes.length ||
    config.skills.length !== eligibleSkills.length ||
    config.tools.length !== eligibleTools.length;
  const update = (patch: Partial<Composition>) => setConfig((prev) => ({ ...prev, ...patch }));
  return (
    <section>
      <div className="page-heading">
        <div>
          <h2>{detail ? "Edit configuration" : "Configure " + template.name}</h2>
          <p>
            {keyOf(entry.definition)} · {keyOf(entry.definition.graph)}
          </p>
        </div>
        <button type="button" className="secondary" onClick={onCancel}>
          Back
        </button>
      </div>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          validate.mutate(serial);
        }}
      >
        <fieldset className="card stack">
          <legend>Profile</legend>
          <label>
            Profile name
            <input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label>
            Description
            <textarea value={description} maxLength={2000} onChange={(e) => setDescription(e.target.value)} />
          </label>
        </fieldset>
        <fieldset className="card">
          <legend>Tools and skills</legend>
          {[...template.requiredTools, ...template.optionalTools].map((tool) => (
            <label className="check" key={keyOf(tool)}>
              <input
                type="checkbox"
                disabled={!!source && source.requiredTools.some(t => keyOf(t) === keyOf(tool))}
                checked={config.tools.some((b) => keyOf(b.tool) === keyOf(tool))}
                onChange={(e) =>
                  update({
                    tools: e.target.checked
                      ? [...config.tools, { tool }]
                      : config.tools.filter((b) => keyOf(b.tool) !== keyOf(tool))
                  })
                }
              />
              {keyOf(tool)}
              {template.requiredTools.some((t) => keyOf(t) === keyOf(tool)) ? " · required" : ""}
            </label>
          ))}
          <h4>Shared skills</h4>
          {catalog.skills
            .filter(
              (s) =>
                (!source || [...source.requiredSkills, ...source.optionalSkills].some(t => keyOf(t) === keyOf(s.definition))) &&
                s.definition.scope.type !== "user" &&
                s.definition.status === "active" &&
                s.definition.tools.every((t) =>
                  [...template.requiredTools, ...template.optionalTools].some((v) => keyOf(v) === keyOf(t))
                )
            )
            .map(({ definition: s }) => (
              <label className="check" key={keyOf(s)}>
                <input
                  type="checkbox"
                  disabled={!!source && source.requiredSkills.some(t => keyOf(t) === keyOf(s))}
                  checked={config.skills.some((t) => keyOf(t) === keyOf(s))}
                  onChange={(e) =>
                    update({
                      skills: e.target.checked
                        ? [...config.skills, { id: s.id, version: s.version }]
                        : config.skills.filter((t) => keyOf(t) !== keyOf(s))
                    })
                  }
                />
                {s.name} v{s.version} · requires {s.tools.map(keyOf).join(", ") || "no tools"}
              </label>
            ))}
        </fieldset>
        {lambda && (
          <fieldset className="card stack">
            <legend>AWS resource bindings</legend>
            <ErrorMessage error={aws.error} />
            <label>
              Eligible connector
              <select
                value={connectorId}
                onChange={(e) => {
                  setConnector(e.target.value);
                  setResources([]);
                }}
              >
                <option value="">Select a connector</option>
                {(aws.isError ? [] : (aws.data ?? [])).map((c) => (
                  <option value={c.id} key={c.id}>
                    {c.name} · {c.mode}
                  </option>
                ))}
              </select>
            </label>
            {connector && <GroupPicker key={connector.id} ws={ws} client={client} multiple
              compatible={choice => choice.member.provider === "aws" && choice.member.connectorId === connector.id &&
                connector.resources.some(row => row.providerResourceId === choice.member.providerResourceId &&
                  row.region === choice.member.region && capabilities.every(cap => row.capabilities.some(c => c === cap)))}
              apply={choices => setResources(choices.map(choice => choice.member.providerResourceId))}/>}
            {connector?.resources.map((r) => (
              <label className="check" key={r.providerResourceId}>
                <input
                  type="checkbox"
                  checked={resources.includes(r.providerResourceId)}
                  onChange={(e) =>
                    setResources(
                      e.target.checked
                        ? [...resources, r.providerResourceId]
                        : resources.filter((id) => id !== r.providerResourceId)
                    )
                  }
                />
                <span>
                  {r.providerResourceId.split(":").at(-1)} · {r.region}
                  <small>
                    {r.providerResourceId} · {r.capabilities.join(", ")}
                  </small>
                </span>
              </label>
            ))}
            {!aws.isLoading && !aws.data?.length && <p>No eligible verified resources in this workspace.</p>}
          </fieldset>
        )}
        {repository && <fieldset className="card stack"><legend>GitHub repository binding</legend>
          <ErrorMessage error={github.error} />
          <label>Eligible GitHub connector<select required value={githubConnectors.has(connectorId) ? connectorId : ""}
            onChange={e => { setConnector(e.target.value); setResources([]); }}>
            <option value="">Select a connector</option>{[...githubConnectors].map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select></label>
          <label>Authorized GitHub repository<select required value={githubSelection?.member.providerResourceId ?? ""}
            onChange={e => setResources(e.target.value ? [e.target.value] : [])}>
            <option value="">Select a repository</option>{githubResources.map(row => <option key={row.member.providerResourceId}
              value={row.member.providerResourceId}>{row.name} · {row.member.providerResourceId}</option>)}
          </select></label>
        </fieldset>}
        {(hasKnowledge || config.knowledgeScopes.length > 0) && (
          <fieldset className="card">
            <legend>Knowledge bindings</legend>
            <ErrorMessage error={scopes.error} />
            {scopes.isLoading && <p>Loading authorised scopes…</p>}
            {options.length === 0 && !scopes.isLoading && <p>No eligible knowledge scopes.</p>}
            {options.map((o) => {
              const k = JSON.stringify(o.scope);
              return (
                <label className="check" key={k}>
                  <input
                    type="checkbox"
                    disabled={o.searchable === false}
                    checked={config.knowledgeScopes.some((s) => JSON.stringify(s) === k)}
                    onChange={(e) =>
                      update({
                        knowledgeScopes: e.target.checked
                          ? [...config.knowledgeScopes, o.scope]
                          : config.knowledgeScopes.filter((s) => JSON.stringify(s) !== k)
                      })
                    }
                  />
                  {o.label} · {o.scope.type}
                  {o.searchable === false && " · no searchable publication"}
                </label>
              );
            })}
          </fieldset>
        )}
        <fieldset className="card stack">
          <legend>Model and limits</legend>
          <p>
            {config.modelConfiguration.providerId} / {config.modelConfiguration.modelId} · simulated provider
            <br />
            Tool calling {model?.capabilities.toolCalling ? "supported" : "unavailable"} · Structured output{" "}
            {model?.capabilities.structuredOutput ? "supported" : "unavailable"}
            {config.modelConfiguration.outputSchema && <> · {keyOf(config.modelConfiguration.outputSchema)}</>}
          </p>
          <div className="panel-grid">
            <label>
              Output tokens
              <input
                type="number"
                min={1}
                required
                value={config.modelConfiguration.maxOutputTokens}
                onChange={(e) =>
                  update({ modelConfiguration: { ...config.modelConfiguration, maxOutputTokens: Number(e.target.value) } })
                }
              />
            </label>
            <label>
              Reasoning effort
              <select
                disabled={!!source}
                value={config.modelConfiguration.reasoningEffort ?? ""}
                onChange={(e) =>
                  update({
                    modelConfiguration: {
                      ...config.modelConfiguration,
                      reasoningEffort: catalog.models[0]?.capabilities.reasoningEfforts.find((v) => v === e.target.value)
                    }
                  })
                }
              >
                <option value="">Provider default</option>
                {catalog.models
                  .find((m) => m.modelId === config.modelConfiguration.modelId)
                  ?.capabilities.reasoningEfforts.map((v) => (
                    <option key={v}>{v}</option>
                  ))}
              </select>
            </label>
            {Object.entries(limitLabels).map(([key, label]) => {
              const k = key as keyof Composition["executionLimits"];
              return (
                <label key={key}>
                  {label}
                  <input
                    type="number"
                    min={key === "maxRetries" ? 0 : 1}
                    disabled={!!source}
                    value={config.executionLimits[k] ?? ""}
                    onChange={(e) =>
                      update({
                        executionLimits: {
                          ...config.executionLimits,
                          [k]: e.target.value === "" ? undefined : Number(e.target.value)
                        }
                      })
                    }
                  />
                </label>
              );
            })}
          </div>
          <p>
            Platform ceilings can lower these requested limits. Policy · {config.policyReferences.map((p) => p.id).join(", ")}
          </p>
        </fieldset>
        {inaccessible && !scopes.isLoading && !aws.isFetching && (
          <div role="alert">
            A binding is no longer eligible.
            <button
              type="button"
              className="quiet"
              onClick={() => {
                setResources(rows.map((row) => row.providerResourceId));
                if (!connector) setConnector("");
                update({ knowledgeScopes: eligibleScopes, skills: eligibleSkills, tools: eligibleTools });
                setReview(undefined);
              }}
            >
              Remove unavailable selections
            </button>
          </div>
        )}
        {stale && <p role="alert">A newer configuration was saved. Reopen the editor to use the latest version.</p>}
        <ErrorMessage error={validate.error || save.error} />
        <div>
          <button disabled={stale || validate.isPending || save.isPending}>Review configuration</button>
        </div>
      </form>
      {validated && !inaccessible && (
        <article className="card stack">
          <h3>Configuration review</h3>
          <b>
            {name} · {template.name}
          </b>
          <p>
            {keyOf(entry.definition)} · {config.skills.map(keyOf).join(", ") || "No shared skills"} ·{" "}
            {config.tools.map((b) => keyOf(b.tool)).join(", ")}
          </p>
          <p>
            {connector
              ? connector.mode +
                " · " +
                connector.name +
                " · " +
                rows.map((r) => r.providerResourceId + " (" + r.region + ")").join(", ") +
                " · " +
                capabilities.join(", ")
              : "No AWS bindings"}
          </p>
          <p>
            {options
              .filter((o) => config.knowledgeScopes.some((s) => JSON.stringify(s) === JSON.stringify(o.scope)))
              .map((o) => o.label)
              .join(", ") || "No knowledge bindings"}
          </p>
          <p>
            {config.modelConfiguration.modelId} · {config.modelConfiguration.maxOutputTokens} output tokens ·{" "}
            {Object.entries(config.executionLimits)
              .map(([k, v]) => limitLabels[k as keyof typeof limitLabels] + " " + v)
              .join(" · ")}
          </p>
          {source && <p>Source template · {keyOf(source)}</p>}
          <Readiness value={review} />
          <button disabled={stale || inaccessible || review.issues.length > 0 || save.isPending} onClick={() => save.mutate()}>
            Save profile version
          </button>
        </article>
      )}
    </section>
  );
}
export function Readiness({ value: r }: { value: Detail["readiness"] }) {
  return (
    <div>
      <dl className="details">
        {[
          ["Composition", r.compositionState[0]!.toUpperCase() + r.compositionState.slice(1)],
          ["Graph and tools", r.runtimeAvailable ? "Available" : "Unavailable"],
          ["Connector scope", r.connectorReady ? "Eligible or unused" : "Unavailable"],
          ["Your execution access", r.principalEligible ? "Eligible" : "Unavailable"]
        ].map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {r.issues.length > 0 && (
        <ul role="alert">
          {r.issues.map((i, n) => (
            <li key={n}>
              {i.path.join(" / ")} · {i.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
