import { DemoMode, type QaFixtureStatus, type QaGenerationPreparation, type QaPreparationId, QaProfileId as QaProfileIdSchema } from "@agentcontext/contracts";
import type { WorkspaceMembership } from "@agentcontext/domain";
import {
  demoMemberships, demoUsers, demoWorkspaces, qaMemberships, qaOwner, qaUsers, qaWorkspaces
} from "./fixtures";
import { scenarioManifest } from "./scenario-manifests";
import type { DemoScenarioIdType } from "./index";

export const qaFixtureVersion = 1;
export { qaOwner };
export type QaProfileId = typeof QaProfileIdSchema.options[number];
export type QaRuntimeMode = typeof DemoMode.options[number];

const personaIds = {
  "user-olivia": "P-ORG-OWNER", "user-daniel": "P-AGENT-OWNER", "user-maya": "P-KNOWLEDGE-OWNER",
  "user-alex": "P-AGENT-EDITOR", "user-sam": "P-KNOWLEDGE-EDITOR", "user-jordan": "P-VIEWER",
  "user-taylor": "P-RESTRICTED", "user-temporary": "P-TEMPORARY", "user-suspended": "P-SUSPENDED",
  "user-sarah": "P-APPROVAL-REVIEWER", "user-james": "P-LEAST-PRIVILEGE-OPERATOR",
  "user-priya": "P-INDEPENDENT-OWNER", "user-thomas": "P-RESTRICTED-EDITOR", "user-emma": "P-NO-MEMBERSHIP"
} as const;
type UserId = keyof typeof personaIds;
const purpose: Record<UserId, string> = {
  "user-olivia": "Organisation administration and Scenario Lab",
  "user-daniel": "Managed Agent Workspace administration and execution",
  "user-maya": "Knowledge Workspace ownership and Jira reviewer alias",
  "user-alex": "Agent authoring and editor permissions",
  "user-sam": "Knowledge authoring and independent publication review requests",
  "user-jordan": "Viewer and cross-workspace access controls",
  "user-taylor": "Viewer with an exact agent read deny",
  "user-temporary": "Required password change",
  "user-suspended": "Suspended-account authentication denial",
  "user-sarah": "Independent Jira decision as a Platform owner",
  "user-james": "Exact Lambda Investigator execution grant as a viewer",
  "user-priya": "Independent Agent Workspace and workspace-owned connectors",
  "user-thomas": "Editor with overlapping exact allow and deny",
  "user-emma": "Active organisation member with zero workspaces"
};

const allWorkspaces = demoWorkspaces.map(workspace => workspace.id);
const extras = ["workspace-qa-repository", "workspace-qa-empty-agent", "workspace-qa-empty-knowledge",
  "workspace-qa-business-operations", "workspace-qa-business-knowledge"] as const;

type Variant = { scenarioId: DemoScenarioIdType; purpose: string };
type ProfileDefinition = {
  baseScenarioId: DemoScenarioIdType;
  additions: readonly UserId[];
  extraWorkspaces: readonly string[];
  preparation: readonly QaPreparationId[];
  variants: readonly Variant[];
  features: readonly string[];
  recipes: readonly string[];
  limitations: readonly string[];
  tests: readonly string[];
  journeys: readonly string[];
};
const variant = (scenarioId: DemoScenarioIdType, purpose: string): Variant => ({ scenarioId, purpose });

const definitions = {
  blank: {
    baseScenarioId: "new-organisation", additions: [], extraWorkspaces: [], preparation: [], variants: [],
    features: ["Organisation owner", "Zero-workspace and first-user flows"],
    recipes: ["Create an Agent or Knowledge Workspace as QA Owner and assign its first member."],
    limitations: ["Persistent identities and organisation policy survive if this profile replaces an earlier run."],
    tests: ["QA-AUTH-001", "QA-WS-001"], journeys: ["UJ-001", "UJ-002"]
  },
  minimal: {
    baseScenarioId: "healthy", additions: ["user-emma"], extraWorkspaces: [extras[1], extras[2]], preparation: [], variants: [],
    features: ["Owner, editor and viewer controls", "Empty Agent and Knowledge Workspaces", "Checkout draft and notes"],
    recipes: ["Sign in as the workspace owners to inspect both empty workspace types."],
    limitations: ["Uses the standard five workspaces so the accepted role fixtures remain available."],
    tests: ["QA-AUTH-001", "QA-USR-003", "QA-WS-001"], journeys: ["UJ-001", "UJ-025"]
  },
  full: {
    baseScenarioId: "knowledge-assistant", additions: ["user-sarah", "user-james", "user-priya", "user-thomas", "user-emma"],
    extraWorkspaces: extras, preparation: ["independent-github", "managed-github", "retrieval-dataset", "knowledge-review", "repository-investigator"],
    variants: [variant("lambda-investigation", "Native Lambda reports"), variant("jira-follow-up", "Independent Jira decisions"),
      variant("lambda-task-conversation", "Task consent and delivery"), variant("scout-anomaly", "Scheduled Scout and report")],
    features: ["All personas", "Managed AWS and GitHub", "Independent GitHub", "Reviewed knowledge and pending review", "Retrieval dataset"],
    recipes: ["Run supported published profiles to generate traces and artifacts.", "Use an isolated variant to prepare approvals or task proposals."],
    limitations: ["Execution results and task outcomes come from operations in their applicable generation."],
    tests: ["QA-AUTH-001", "QA-AB-001", "QA-RAG-001", "QA-KW-003"], journeys: ["UJ-005", "UJ-009", "UJ-010", "UJ-013", "UJ-025"]
  },
  security: {
    baseScenarioId: "explicit-resource-denial", additions: ["user-james", "user-thomas", "user-emma"], extraWorkspaces: [],
    preparation: [], variants: [variant("cross-workspace-denial", "Membership isolation"), variant("suspended-account", "Suspended sign-in"),
      variant("temporary-password", "Required password change")],
    features: ["Exact deny precedence", "No-membership, temporary and suspended personas"],
    recipes: ["Compare Thomas reading Lambda Investigator with reading Knowledge Assistant.", "Compare James starting Lambda Investigator with attempting execution outside his workspace."],
    limitations: ["Use knowledge or GitHub workflows to generate retained evidence before testing its withdrawal."],
    tests: ["QA-AUTH-002", "QA-IAM-001"], journeys: ["UJ-005", "UJ-021", "UJ-025"]
  },
  aws: {
    baseScenarioId: "lambda-investigation", additions: ["user-james", "user-priya"], extraWorkspaces: [extras[0]], preparation: ["independent-aws"],
    variants: [variant("scout-anomaly", "Scout threshold and triggered report"), variant("connector-outage", "Metrics outage and recovery")],
    features: ["Three selected Managed Lambda targets", "Independent synthetic AWS inventory", "Lambda Investigator and reviewed runbook"],
    recipes: ["Compare the Platform share with the unshared Cloud Operations Workspace."],
    limitations: ["Native Scout and outage variants require Simulated mode."],
    tests: ["QA-CON-001", "QA-EXEC-001", "QA-SCOUT-001"], journeys: ["UJ-003", "UJ-011", "UJ-017", "UJ-021"]
  },
  github: {
    baseScenarioId: "healthy", additions: ["user-james", "user-priya"], extraWorkspaces: [extras[0]], preparation: ["independent-github", "managed-github", "repository-investigator"],
    variants: [],
    features: ["GitHub App scope for checkout and runbooks", "Independent PAT scope for checkout", "Synchronized runbooks source"],
    recipes: ["Run QA Repository Investigator against admitted checkout repository 60 in Simulated. In Engineering Knowledge, run ingestion on the prepared runbooks source.",
      "Use the separately documented synthetic lifecycle to retire and replace a setup."],
    limitations: ["Native repository reads require Simulated mode. Setup replacement and protected live acceptance are separate flows."],
    tests: ["QA-CON-002", "QA-CON-003", "QA-EXEC-003"], journeys: ["UJ-004", "UJ-007", "UJ-012", "UJ-022"]
  },
  knowledge: {
    baseScenarioId: "knowledge-assistant", additions: [], extraWorkspaces: [extras[4]], preparation: ["retrieval-dataset", "knowledge-review"],
    variants: [variant("stale-documentation", "Conflicting reviewed sources"), variant("retrieval-regression", "Degraded and recovered retrieval")],
    features: ["Reviewed publications, collections and notes", "Synchronized Git and refinery evidence", "Pending publication and retrieval dataset"],
    recipes: ["Create a Confluence or Jira source and sync it for source withdrawal exercises."],
    limitations: ["Conflicting-source native execution requires Simulated mode."],
    tests: ["QA-KW-003", "QA-KR-001", "QA-RAG-002"], journeys: ["UJ-007", "UJ-008", "UJ-009", "UJ-014", "UJ-027"]
  },
  approvals: {
    baseScenarioId: "jira-follow-up", additions: ["user-sarah"], extraWorkspaces: [], preparation: [], variants: [],
    features: ["Governed synthetic Jira operation", "Requester Daniel, reviewers Maya and Sarah", "Viewer exclusion"],
    recipes: ["As Daniel, start Checkout follow-up to generate a pending request. Approve or deny as Sarah. Reset and repeat for the other decision."],
    limitations: ["Simulated only. The current Jira policy requires a Platform owner, and therefore permits other eligible Platform approvals."],
    tests: ["QA-HITL-001", "QA-HITL-002", "QA-GOV-002"], journeys: ["UJ-015", "UJ-016"]
  },
  tasks: {
    baseScenarioId: "lambda-task-conversation", additions: ["user-james"], extraWorkspaces: [extras[3]], preparation: ["task-draft"],
    variants: [variant("scout-anomaly", "Scheduled Scout, matched observation and report")],
    features: ["Fixed task clock", "Scoped Lambda consent", "Weekday task draft with conditional inbox delivery", "Business Operations Workspace"],
    recipes: ["Activate the prepared weekday draft in Tasks and use Scenario Lab to reach its due time. Use My Agents to test a fresh proposal.",
      "Repeat with different delivery conditions to inspect run history, notifications and artifacts."],
    limitations: ["Requires native Simulated execution for task results. The business workspace does not inherit Platform scope."],
    tests: ["QA-TRG-001", "QA-TASK-001"], journeys: ["UJ-018", "UJ-019", "UJ-020"]
  },
  failures: {
    baseScenarioId: "indexing-failure", additions: [], extraWorkspaces: [], preparation: [],
    variants: [variant("connector-outage", "Metrics outage and clean rerun"), variant("retrieval-regression", "Higher-level retrieval recovery"),
      variant("lambda-investigation", "Model or execution faults and clean controls")],
    features: ["Indexing failure control", "Alternate synthetic outage and retrieval fault generations"],
    recipes: ["Follow the canonical scenario steps, then clear the fault or retry and record the healthy control."],
    limitations: ["Native faults and traces require Simulated mode. Each fault variant occupies its own generation."],
    tests: ["QA-KR-002", "QA-EXEC-002", "QA-RAG-002"], journeys: ["UJ-023"]
  }
} as const satisfies Record<QaProfileId, ProfileDefinition>;

export function qaProfile(id: QaProfileId) {
  const definition: ProfileDefinition = definitions[id];
  const manifest = scenarioManifest(definition.baseScenarioId);
  const modes: readonly QaRuntimeMode[] = id === "tasks" ? ["simulated"] : manifest.modes;
  return { ...definition, id, fixtureVersion: qaFixtureVersion, modes,
    workspaces: id === "blank" ? [] : [...allWorkspaces, ...definition.extraWorkspaces],
    personas: [qaOwner, ...(id === "blank" ? [] : [...demoUsers.slice(1), ...qaUsers.filter(user =>
      definition.additions.some(userId => user.id === userId))])].map(user => personaId(user.id)) };
}

function personaId(id: string) {
  const result = personaIds[id as UserId];
  if (!result) throw new Error("Unmapped QA fixture account");
  return result;
}

export function qaFixturePlan(profileId: QaProfileId, scenario: DemoScenarioIdType, mode: QaRuntimeMode) {
  const profile = qaProfile(profileId);
  const empty = scenarioManifest(scenario).seed === "empty";
  const additionalUsers = empty ? [] : qaUsers.filter(user => profile.additions.some(id => user.id === id));
  const additionalWorkspaces = empty ? [] : qaWorkspaces.filter(workspace => profile.extraWorkspaces.includes(workspace.id));
  const additionalMemberships = empty ? [] : qaMemberships.filter(member =>
    (additionalUsers.some(user => user.id === member.userId) || additionalWorkspaces.some(ws => ws.id === member.workspaceId)) &&
    (member.userId !== "user-sarah" || scenario === "jira-follow-up"));
  const preparation: QaPreparationId[] = [];
  const skipped: QaGenerationPreparation["skipped"] = [];
  for (const preparationId of profile.preparation) {
    if (empty) skipped.push({ preparationId, reason: "empty-scenario" });
    else if (preparationId === "retrieval-dataset" && scenario === "retrieval-regression") preparation.push(preparationId);
    else if (scenario !== profile.baseScenarioId) skipped.push({ preparationId, reason: "alternate-scenario" });
    else if (preparationId === "repository-investigator" && mode === "mock") {
      skipped.push({ preparationId, reason: "unsupported-runtime" });
    } else preparation.push(preparationId);
  }
  // The canonical retrieval scenario creates the same dataset even for profiles without that recipe.
  if (scenario === "retrieval-regression" && !preparation.includes("retrieval-dataset")) preparation.push("retrieval-dataset");
  return { additionalUsers, additionalWorkspaces, additionalMemberships, preparation, skipped };
}

export function qaFixtureStatus(profileId: QaProfileId, mode: QaRuntimeMode, scenario: DemoScenarioIdType): QaFixtureStatus {
  const profile = qaProfile(profileId);
  const manifest = scenarioManifest(scenario);
  const { additionalUsers, additionalMemberships } = qaFixturePlan(profileId, scenario, mode);
  const users = manifest.seed === "empty" ? [qaOwner] : [qaOwner, ...demoUsers.slice(1), ...additionalUsers];
  const memberships: WorkspaceMembership[] = [...demoMemberships, ...additionalMemberships];
  if (scenario === "scout-anomaly" || (profileId === "tasks" && scenario === profile.baseScenarioId)) {
    memberships.push({ ...demoMemberships[0]!, userId: qaOwner.id, role: "editor" });
  }
  if (manifest.seed === "jira") memberships.push({ ...demoMemberships[0]!, userId: "user-maya" });
  if (manifest.seed === "knowledge" || manifest.seed === "investigation") {
    const workspaces = manifest.seed === "knowledge" ? ["workspace-checkout", "workspace-engineering"] : ["workspace-checkout"];
    memberships.push(...workspaces.map(workspaceId => ({ ...demoMemberships[0]!, userId: "user-daniel", role: "viewer" as const, workspaceId })));
  }
  return {
    fixtureVersion: qaFixtureVersion, profileId, mode, scenarioId: scenario, defaultOwnerId: qaOwner.id, authentication: "normal-password",
    personas: users.map(user => ({
      id: personaId(user.id), userId: user.id, displayName: user.displayName, email: user.email, purpose: purpose[user.id as UserId],
      organisationRole: user.organisationRole,
      accountState: user.status === "suspended" ? "suspended" : user.mustChangePassword ? "password-change-required" : "active",
      switchEligibility: user.status === "active" && !user.mustChangePassword ? "normal-login" : "negative-test",
      memberships: scenario === "new-organisation" ? [] : memberships.filter(item => item.userId === user.id)
        .map(({ workspaceId, role }) => ({ workspaceId, role })),
      aliases: user.id === "user-daniel" ? ["P-AGENT-OPERATOR"] :
        user.id === "user-maya" && manifest.seed === "jira" ? ["P-JIRA-REVIEWER"] : [],
      profiles: QaProfileIdSchema.options.filter(id => qaProfile(id).personas.includes(personaId(user.id)))
    })),
    variants: profile.variants.map(row => ({ ...row, modes: scenarioManifest(row.scenarioId).modes }))
  };
}
