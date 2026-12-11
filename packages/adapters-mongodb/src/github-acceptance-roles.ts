import type { Db } from "mongodb";
import { fingerprint } from "./fingerprint";
import { z } from "zod";
import { secretRoles } from "./secret-roles";
import { githubAcceptanceDatabase, githubIamFenceCollection } from "./github-iam-fence";

export function githubAcceptanceRoles(database: string, provider = "mongodb") {
  if (!githubAcceptanceDatabase.test(database) || (provider !== "mongodb" && provider !== "aws-secrets-manager")) {
    throw new Error("Invalid GitHub acceptance role scope");
  }
  const grant = (collection: string,...actions: string[]) => ({ resource: { db: database,collection },actions });
  const scoped = (collections: readonly string[],...actions: string[]) => collections.map(collection => grant(collection,...actions));
  const authority = [
    ...scoped(["iam_sessions","iam_accounts","iam_credentials","iam_workspaces","iam_memberships","iam_grants","iam_changes",
      "connector_credentials","connector_credential_operations","connector_credential_versions","connector_credential_grants",
      "connector_activations","connector_shares","github_connector_setups","github_verified_coverage",
      "exec_policies","exec_policy_current","schema_control"],"find"),
    grant("iam_organisations","find"),grant(githubIamFenceCollection,"find","update"),grant("workspace_modes","find"),
    grant("audit_events","insert"),grant("","listCollections","listIndexes")
  ];
  const sharedExecution = [
    ...scoped(["profile_bindings","profile_versions","exec_definitions","exec_approvals","exec_content","exec_checkpoints"],"find"),
    ...scoped(["exec_records","exec_invocations","exec_attempts"],"find","update"),
    grant("exec_events","find","insert"),
    grant("exec_traces","find","insert","remove")
  ];
  const ordinary = [
    ...authority,...sharedExecution,grant("exec_evidence","find"),grant("profile_bindings","update"),
    ...scoped(["exec_records","exec_invocations","exec_attempts","exec_content","exec_checkpoints",
      "profile_bindings","profile_versions","exec_definitions"],"insert"),
    ...scoped(["exec_starts","exec_model_results","source_binding_versions","knowledge_snapshots","knowledge_job_evidence",
      "knowledge_revisions","knowledge_approvals","knowledge_receipts","operation_receipts"],"find","insert"),
    ...scoped(["exec_pending","exec_models","exec_continuity","source_bindings","knowledge_jobs","knowledge_collections",
      "knowledge_documents","knowledge_notes","knowledge_refineries","knowledge_reviews","knowledge_publications",
      "knowledge_generations","knowledge_chunks","resource_groups"],"find","insert","update"),
    ...scoped(["knowledge_questions","knowledge_answers","knowledge_claims","knowledge_evidence","knowledge_assessments",
      "knowledge_evidence_links"],"find","insert","update","remove"),
    grant("exec_outbox","find","insert"),grant("audit_events","find")
  ];
  const actions = [...authority,...sharedExecution,grant("exec_evidence","find","insert"),grant("source_bindings","find","update"),grant("source_binding_versions","find"),grant("exec_continuity","find")];
  const management = [
    ...authority,grant("iam_organisations","update"),grant("workspace_modes","update"),grant("iam_changes","insert"),
    ...scoped(["github_connector_setups","connector_credentials","connector_credential_operations","connector_activations",
      "connector_shares","operation_receipts"],"find","insert","update"),
    ...scoped(["github_verified_coverage","connector_credential_versions"],"find","insert")
  ];
  const vault = secretRoles(database);
  return {
    "github-acceptance-ordinary": combine(ordinary),
    "github-acceptance-authentication": combine([
      ...scoped(["iam_sessions"],"find","insert","update"),...scoped(["iam_accounts","iam_credentials","iam_organisations"],"find","update"),
      grant(githubIamFenceCollection,"update"),
      grant("iam_changes","insert"),grant("audit_events","insert"),grant("iam_throttle","find","insert","update","remove"),
      grant("schema_control","find"),grant("","listCollections","listIndexes")
    ]),
    "github-acceptance-action": combine(actions),
    "github-acceptance-management": combine(management),
    ...(provider === "mongodb" && {
      "github-acceptance-vault-reader": combine(vault.action),
      "github-acceptance-vault-admission": combine([...vault.administration,...vault.recovery,...vault.cleanup]),
      "github-acceptance-vault-key-admin": combine(vault.keyMaintenance)
    })
  };
}

const privilege = z.object({
  resource: z.object({ db: z.string(),collection: z.string() }).strict(),actions: z.array(z.string())
}).strict();
type Privilege = z.output<typeof privilege>;
const tuples = (privileges: Privilege[]) => [...new Set(privileges.flatMap(entry => entry.actions.map(action =>
  JSON.stringify([entry.resource.db,entry.resource.collection,action]))))].sort();

export function githubAcceptanceRoleDigest(database:string,roles:readonly string[]) {
  const declared: Record<string,Privilege[]> = githubAcceptanceRoles(database);
  const privileges = roles.flatMap(role => declared[role] ?? []);
  if (!privileges.length || roles.some(role=>!declared[role])) throw new Error("Invalid GitHub acceptance role digest");
  return fingerprint(tuples(privileges));
}
const identity = z.object({
  authInfo: z.object({
    authenticatedUsers: z.array(z.object({ user: z.string(),db: z.string() })).length(1),
    authenticatedUserRoles: z.array(z.object({ role: z.string(),db: z.string() })),
    authenticatedUserPrivileges: z.array(privilege)
  })
});

export async function verifyGitHubAcceptanceDatabaseRoles(db: Db,roles: readonly string[]) {
  const { authInfo } = identity.parse(await db.command({ connectionStatus: 1,showPrivileges: true }));
  const actualRoles = new Set(authInfo.authenticatedUserRoles.filter(role => role.db === db.databaseName).map(role => role.role));
  if (authInfo.authenticatedUsers[0]?.db !== db.databaseName ||
      authInfo.authenticatedUserRoles.length !== roles.length || actualRoles.size !== roles.length ||
      roles.some(role => !actualRoles.has(role))) {
    throw new Error("GitHub acceptance database identity unavailable");
  }
  const observed = fingerprint(tuples(authInfo.authenticatedUserPrivileges));
  if (observed !== githubAcceptanceRoleDigest(db.databaseName,roles)) throw new Error("GitHub acceptance database privileges differ");
  return observed;
}
function combine(privileges: Privilege[]) {
  const collected = new Map<string,Privilege>();
  for (const { resource,actions } of privileges) {
    const prior = collected.get(resource.collection);
    if (!prior) collected.set(resource.collection,{ resource,actions: [...actions] });
    else prior.actions = [...new Set([...prior.actions,...actions])];
  }
  return [...collected.values()];
}
