import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { AgentContextApiClient, AgentContextApiError } from "@agentcontext/api-client";

interface AppProps {
  runtimeMode: "mock" | "simulated";
}

const workspaceId = "workspace-platform";

export default function App({ runtimeMode }: AppProps) {
  const [active, setActive] = useState<"knowledge" | "agents" | "governance">("agents");
  const [name, setName] = useState("");
  const [archetype, setArchetype] = useState<"investigator" | "knowledge" | "interview" | "scout" | "workflow">("investigator");
  const [principal, setPrincipal] = useState<"owner" | "editor" | "viewer">("owner");
  const client = new AgentContextApiClient({ principal });
  const queryClient = useQueryClient();
  const agents = useQuery({
    queryKey: ["agents", workspaceId, principal],
    queryFn: () => client.listAgents(workspaceId)
  });
  const create = useMutation({
    mutationFn: (input: { name: string; archetype: typeof archetype }) => client.createAgent(workspaceId, input),
    onSuccess: async () => {
      setName("");
      await queryClient.invalidateQueries({ queryKey: ["agents", workspaceId, principal] });
    }
  });
  const reset = useMutation({
    mutationFn: () => client.reset(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["agents", workspaceId, principal] });
    }
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    create.mutate({ name, archetype });
  }

  const errorMessage = create.error instanceof AgentContextApiError
    ? `${create.error.details.code}: ${create.error.details.message}`
    : create.error?.message;

  return (
    <main style={{ fontFamily: "system-ui", maxWidth: 960, margin: "0 auto", padding: 24 }}>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h1>AgentContext</h1>
        <span data-testid="runtime-mode">{runtimeMode} mode</span>
      </header>
      <nav style={{ display: "flex", gap: 12 }}>
        <button onClick={() => setActive("knowledge")}>Knowledge</button>
        <button onClick={() => setActive("agents")}>Agents</button>
        <button onClick={() => setActive("governance")}>Governance</button>
      </nav>

      {active !== "agents" ? (
        <section>
          <h2>{active[0]?.toUpperCase()}{active.slice(1)}</h2>
          <p>Future milestone — clearly not implemented in Milestone 0.</p>
        </section>
      ) : (
        <section>
          <h2>Agents</h2>
          <div style={{ display: "flex", gap: 12, marginBottom: 16 }}>
            <label>
              Demo principal
              <select value={principal} onChange={(event) => setPrincipal(event.target.value as typeof principal)}>
                <option value="owner">Owner</option>
                <option value="editor">Editor</option>
                <option value="viewer">Viewer</option>
              </select>
            </label>
            <button type="button" onClick={() => reset.mutate()}>Reset demo</button>
          </div>
          <form onSubmit={submit} style={{ display: "flex", gap: 8, marginBottom: 16 }}>
            <input
              aria-label="Agent name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Agent name"
            />
            <select aria-label="Agent archetype" value={archetype} onChange={(event) => setArchetype(event.target.value as typeof archetype)}>
              <option value="investigator">investigator</option>
              <option value="knowledge">knowledge</option>
              <option value="interview">interview</option>
              <option value="scout">scout</option>
              <option value="workflow">workflow</option>
            </select>
            <button type="submit" disabled={create.isPending}>Create agent</button>
          </form>
          {errorMessage && <p role="alert">{errorMessage}</p>}
          {agents.isLoading && <p>Loading agents...</p>}
          {agents.isError && <p role="alert">{agents.error instanceof AgentContextApiError ? agents.error.details.message : "Could not load agents"}</p>}
          {agents.data && (
            <ul>
              {agents.data.map((agent) => (
                <li key={agent.id}>{agent.name} — {agent.archetype} — {agent.status}</li>
              ))}
            </ul>
          )}
        </section>
      )}
    </main>
  );
}
