import { DemoScenario, DemoScenarioId, type LabSnapshot } from "@agentcontext/contracts";
import { demoUsers, demoWorkspaces } from "./fixtures";

type Manifest = LabSnapshot["scenarios"][number];
type Id = Manifest["id"];
const fixed = "2026-01-15T12:00:00.000Z";
const platform = "workspace-platform", checkout = "workspace-checkout";
const entry = (id: Id, name: string, category: Manifest["category"], seed: Manifest["seed"], persona: string,
  workspace: string | null, description: string, steps: string[], expected: string,
  extra: Partial<Pick<Manifest, "defaultFaults" | "initialTime" | "modes">> = {}): Manifest => ({
    id, version: 1, name, category, seed, description, personas: [persona], workspaces: workspace ? [workspace] : [],
    modes: ["mock", "simulated"], initialTime: null, defaultFaults: [], steps, expected, ...extra
  });

export function validateScenarioRegistry(input: readonly unknown[]) {
  const rows = input.map(row => DemoScenario.parse(row));
  if (new Set(rows.map(row => row.id)).size !== rows.length || DemoScenarioId.options.some(id => !rows.some(row => row.id === id)))
    throw new Error("Duplicate or missing scenario ID");
  for (const row of rows) {
    if (row.personas.some(id => !demoUsers.some(user => user.id === id)) ||
        row.workspaces.some(id => !demoWorkspaces.some(ws => ws.id === id)) || (row.seed === "empty" && row.workspaces.length))
      throw new Error("Unknown scenario fixture reference");
  }
  return rows;
}
export const demoScenarios = validateScenarioRegistry([
  entry("healthy","Healthy organisation","Organisation","standard","user-daniel",platform,"Explore the seeded organisation and its workspaces.",
    ["Open Agents in Platform Engineering Agents."],"The agent list reflects Daniel’s workspace membership."),
  entry("new-organisation","New organisation","Organisation","empty","user-olivia",null,"Start with persistent identities and no workspaces.",
    ["Sign back in as a current organisation owner.","Open Workspaces and create a workspace."],"The new workspace appears after creation."),
  entry("restricted-user","Restricted user","Governance","standard","user-taylor",platform,"Explore restricted workspace and agent access.",
    ["Sign in as Taylor and inspect Agents and Demo environment."],"The deny grant filters the agent list and lab controls require an owner."),
  entry("suspended-account","Suspended account","Governance","standard","user-suspended",null,"Exercise a suspended fixture account.",
    ["Try to sign in as the suspended fixture user."],"Authentication declines the suspended account."),
  entry("temporary-password","Temporary-password login","Governance","standard","user-temporary",null,"Exercise a required credential change.",
    ["Sign in as Temporary User and complete the password-change flow."],"The original temporary login requires a password change."),
  entry("cross-workspace-denial","Cross-workspace denial","Governance","standard","user-jordan",platform,"Explore membership-scoped workspace visibility.",
    ["Sign in as Jordan and inspect the workspace selector."],"Restricted Security Agents is outside the viewer’s memberships."),
  entry("explicit-resource-denial","Explicit resource denial","Governance","standard","user-taylor",platform,"Inspect the deny grant on Lambda Investigator.",
    ["Inspect Resource access as Daniel.","Sign in as Taylor and open Agents."],"The explicit deny takes precedence over the workspace role."),
  entry("jira-follow-up","Synthetic Jira follow-up","Agents","jira","user-daniel",platform,"Independently review a proposed checkout Task in the simulated graph.",
    ["Run Checkout follow-up.","Have a separate authorised reviewer approve or deny the request in Approval Inbox."],"A denial ends the request before provider dispatch.", { modes: ["simulated"] }),
  entry("knowledge-assistant","Knowledge Assistant","Knowledge","knowledge","user-daniel",platform,"Ask a question about reviewed checkout and engineering knowledge.",
    ["Open My Agents and ask how checkout order processing works."],"The simulated graph cites permitted publications. Browser mock labels its replay."),
  entry("lambda-investigation","Lambda Insights investigation","Agents","investigation","user-daniel",platform,"Investigate three scoped synthetic Lambda functions and a reviewed checkout runbook.",
    ["Open My Agents and ask about checkout duration.","Inspect the execution trace."],"The simulated graph collects bounded metrics and runbook evidence."),
  entry("lambda-task-conversation","Lambda task conversation","Agents","investigation","user-daniel",platform,"Review and confirm a weekday task with a fixed virtual clock.",
    ["Grant background consent for the selected Lambda scope.","Ask for a weekday checkout configuration review in My Agents and confirm it.",
      "Advance the demo clock and inspect run history."],"The existing scheduler dispatches one run when its weekday occurrence is due.", { initialTime: fixed }),
  entry("indexing-failure","Indexing failure and retry","Knowledge","standard","user-maya",checkout,"Index a baseline revision, then exercise an indexing failure on its replacement.",
    ["Publish an approved revision, then publish a second revision.","Inspect the failed replacement index, then retry indexing."],"Only successfully indexed revisions become searchable.", { defaultFaults: [{id:"indexing-failure",remaining:1}] }),
  entry("scout-anomaly","Scheduled checkout anomaly","Agents","investigation","user-daniel",platform,"Monitor checkout with a versioned Scout rule and a 15-minute schedule.",
    ["Advance the clock by fifteen minutes.","Sign in as Daniel and open Scouts to inspect the observation, episode and report."],"The native worker measures checkout duration and evaluates the threshold.", { initialTime:"2026-01-15T13:00:00.000Z", modes:["simulated"] }),
  entry("connector-outage","Checkout metrics outage","Agents","investigation","user-daniel",platform,"Investigate checkout while authorised metrics requests fail.",
    ["Run a checkout duration investigation in My Agents and inspect Trace Explorer.","Clear metrics-unavailable, then start a fresh investigation."],"The original provider attempt retains its failed outcome.", {initialTime:fixed, modes:["simulated"], defaultFaults:[{id:"metrics-unavailable",remaining:null}]}),
  entry("stale-documentation","Conflicting documentation","Knowledge","knowledge","user-daniel",platform,"Inspect reviewed publications that disagree about legacy routing.",
    ["Ask Knowledge Assistant which service handles legacy routing.","Read the cited publications."],"The two reviewed sources identify different services.",{initialTime:fixed,modes:["simulated"]}),
  entry("retrieval-regression","Retrieval regression","Knowledge","knowledge","user-maya",checkout,"Compare retrieval evaluation against a temporarily empty synthetic chunk index.",
    ["In Checkout Knowledge, run the seeded Checkout order processing dataset using lexical retrieval.","Clear retrieval-degradation and repeat the same dataset version."],"The evaluation records the actual retrieved references and measured scores.",{initialTime:fixed,defaultFaults:[{id:"retrieval-degradation",remaining:null}]})
]);
export function scenarioManifest(id: Id) {
  const found = demoScenarios.find(row => row.id === id);
  if (!found) throw new Error("Unknown scenario");
  return found;
}
