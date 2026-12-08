import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { controlPin, useScenarioControl } from "./scenario-control";
import {
  ControlActivity, ControlStatus, OperationalClock, ReplacementDialog, ScenarioLibrary, SyntheticFaults, type ReplacementReview
} from "./scenario-control-fields";

export default function ScenarioLab({ client, workspace, user, replaceRealm, signOut, navigate, canNavigate }: {
  client: AgentContextApiClient; workspace: string | undefined;
  user: Awaited<ReturnType<AgentContextApiClient["currentUser"]>>;
  replaceRealm(message?: string): void; signOut(): void; navigate(name: string): void; canNavigate(name: string): boolean;
}) {
  const control = useScenarioControl({ client, user, enabled: true, replaceRealm });
  const { data, send, busy } = control;
  const accounts = useQuery({
    queryKey: ["scenario-accounts", user.organisationId, user.id, data?.generation],
    queryFn: () => client.listUsers(), enabled: !!data
  });
  const [resetReview, setResetReview] = useState<ReplacementReview>();
  const current = data?.scenarios.find(scenario => scenario.id === data.current);

  return <section aria-label="Scenario Lab" className="stack">
    <h2>Scenario Lab</h2>
    <p>Use synthetic credentials only. Loading or resetting signs out everyone in this environment. Clock and fault changes affect shared jobs and provider requests.</p>
    <details className="card stack">
      <summary>Integrated showcase · Checkout reliability</summary>
      <p>Each chapter uses a versioned scenario. Olivia loads it in the Scenario library below. Loading signs everyone out and retires the previous chapter’s tasks, messages, executions and artifacts. Sign in with the chapter’s persona and choose its workspace.</p>
      {[
        { name: "Publish and retrieve knowledge", scenario: "Knowledge Assistant", who: "Maya in Checkout Knowledge, then Daniel in Platform Engineering Agents", steps: "Review a source and its published revision. Search for checkout order processing. Ask Knowledge Assistant how checkout order processing works and inspect its citations.", pages: ["Knowledge Refinery", "Search", "My Agents", "Knowledge Evaluations"] },
        { name: "Investigate checkout duration", scenario: "Lambda Insights investigation", who: "Daniel in Platform Engineering Agents", steps: "Select Lambda Insights and checkout in eu-west-1. Ask how checkout duration changed. Inspect the result, tool evidence and trace, then capture a report.", pages: ["My Agents", "Executions", "Trace Explorer", "Artifacts", "Agent Evals"] },
        { name: "Schedule a private checkout watch", scenario: "Lambda task conversation", who: "Daniel in Platform Engineering Agents", steps: "Daniel adds connector owner Olivia to the workspace as an editor. Olivia grants Daniel background consent for the checkout capabilities and current Lambda Insights version, then advances the clock to 12:45 UTC. In My Agents enter “Notify me when checkout Lambda p95 exceeds 500 ms”. Choose checkout, every 15 minutes and this conversation. Review and confirm. As Olivia advance to 13:00 UTC for a no-match, then 13:15 UTC for a match. Reopen Daniel’s chat to inspect the delivery.", pages: ["AWS connectors", "My Agents", "Tasks", "Notifications"] },
        { name: "Investigate a Scout episode", scenario: "Scheduled checkout anomaly", who: "Olivia advances time, Daniel inspects Platform Engineering Agents", steps: "In simulated mode advance 15 minutes. Inspect the observation, episode and investigation handoff in Scouts. Advance another 15 minutes and inspect the same episode.", pages: ["Scouts", "Executions", "Artifacts"] },
        { name: "Customise an agent", scenario: "Lambda Insights investigation", who: "Daniel in Platform Engineering Agents", steps: "Choose a supported template, review its permitted scope, test and publish it. Open the published profile to author and select a private skill version.", pages: ["Agent Catalog", "Agent Builder", "Agents", "Skills"] },
        { name: "Review a simulated write", scenario: "Synthetic Jira follow-up", who: "Daniel and a separate eligible reviewer in Platform Engineering Agents", steps: "In simulated mode run Checkout follow-up. Inspect the waiting execution. Review the proposal in Approval Inbox and inspect the resumed execution and audit. Use a fresh request to demonstrate denial.", pages: ["My Agents", "Approval Inbox", "Tool Policies", "Audit logs"] },
        { name: "Verify restricted access", scenario: "Keep the chapter containing Daniel’s evidence", who: "Taylor in a separate authenticated session", steps: "Copy a protected evidence link as Daniel, then sign in as Taylor without loading another scenario. Open the saved link and inspect the restricted inbox and workspace selector.", pages: ["Notifications", "Tasks", "Agents"] }
      ].map(chapter => <section className="stack" key={chapter.name}>
        <h3>{chapter.name}</h3><p><strong>{chapter.scenario}</strong> · {chapter.who}</p><p>{chapter.steps}</p>
        <div className="actions">{chapter.pages.map(page => <button key={page} className="secondary" onClick={() => navigate(page)}>{page}</button>)}</div>
      </section>)}
      <p>Browser mock replays investigations in this page. Simulated Fastify executes the graph against scripted providers. Keep the offline runtime open while advancing time.</p>
    </details>
    <button type="button" className="secondary" disabled={busy} onClick={signOut}>Sign out to switch user</button>
    <ControlStatus control={control} />
    {data && current && <fieldset className="stack lab-controls" disabled={busy}>
      <legend>{data.mode} mode · Generation {data.generation} · Revision {data.revision}</legend>
      <div className="card stack"><h3>Scenario library</h3>
        <ScenarioLibrary data={data} onLoad={scenario => {
          if (window.confirm("Load " + scenario.name + ", restore fixtures and sign out all users?")) {
            send({ ...controlPin(data), operation: "load", id: scenario.id });
          }
        }} />
      </div>
      <div className="card stack"><h3>Operational clock</h3>
        <OperationalClock data={data} send={send} client={client} workspace={workspace} userId={user.id}
          navigate={navigate} canNavigate={canNavigate} />
      </div>
      <div className="card stack"><h3>Synthetic faults</h3><SyntheticFaults data={data} send={send} /></div>
      <div className="card stack"><h3>Recent control activity</h3>
        <ControlActivity data={data} />
        <button type="button" className="secondary" onClick={control.refresh}>Refresh control state</button>
        <p>Reset restores this scenario’s operational fixtures. Persistent identities, organisation policies and ownership audit events survive.</p>
        <button type="button" className="secondary" onClick={() => setResetReview({
          command: { ...controlPin(data), operation: "reset" }, name: current.name
        })}>Reset demo</button>
      </div>
      {accounts.data && <details className="card" open><summary>Available accounts</summary>
        <ul>{accounts.data.map(account => <li key={account.id}>{account.displayName} · {account.email} · {account.status}</li>)}</ul>
      </details>}
    </fieldset>}
    {resetReview && !control.denied && <ReplacementDialog review={resetReview} busy={busy}
      send={send} onClose={() => setResetReview(undefined)} />}
  </section>;
}
