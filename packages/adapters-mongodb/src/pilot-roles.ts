import type { Db } from "mongodb";
import { z } from "zod";
import { pilotMongoUsername } from "./pilot-identity";
import { secretRoles } from "./secret-roles";

type Workload =
  | { workload: "api" | "publisher" | "execution" }
  | { workload: "credential"; provider: "mongodb" | "aws-secrets-manager" };
type Action = "listCollections" | "listIndexes" | "find" | "insert" | "update" | "remove";
type Permissions = Readonly<Record<string, readonly Action[]>>;

const foundation = { "": ["listCollections", "listIndexes"], schema_control: ["find"] } as const;
const lifecycleReads = { connector_credential_operations: ["find"], connector_credential_versions: ["find"] } as const;

// These are the startup and application paths in the four pilot entry points. Optional non-pilot
// provider, background task and artifact repository compositions retain their own authority.
const ordinary = {
  api: {
    iam_organisations: ["find", "update"],
    iam_accounts: ["find", "insert", "update"],
    // Owner-approved ISO-R11 exception for durable password change/reset. Insert supports invites.
    iam_credentials: ["find", "insert", "update"],
    iam_sessions: ["find", "insert", "update"],
    iam_throttle: ["find", "insert", "update", "remove"],
    iam_workspaces: ["find", "insert", "update"],
    workspace_modes: ["find", "insert", "update"],
    iam_memberships: ["find", "insert", "update"],
    iam_grants: ["find", "insert", "remove"],
    iam_changes: ["find", "insert"],
    iam_receipts: ["find", "insert"],
    audit_events: ["find", "insert"],
    connector_activations: ["find"],
    connector_shares: ["find"],
    source_bindings: ["find"],
    profile_bindings: ["find"],
    resource_groups: ["find"],
    knowledge_reviews: ["find", "update"],
    knowledge_approvals: ["find", "update"]
  },
  publisher: { exec_outbox: ["find", "update"], exec_records: ["find"] },
  execution: {
    iam_organisations: ["find", "update"],
    iam_accounts: ["find"],
    iam_credentials: ["find"],
    iam_sessions: ["find"],
    iam_workspaces: ["find"],
    workspace_modes: ["find", "update"],
    iam_memberships: ["find"],
    iam_grants: ["find"],
    iam_changes: ["find"],
    profile_bindings: ["find"],
    profile_versions: ["find"],
    audit_events: ["insert"],
    exec_definitions: ["find"],
    exec_outbox: ["find"],
    exec_records: ["find", "update"],
    exec_approvals: ["find"],
    exec_policies: ["find"],
    exec_invocations: ["find"],
    exec_attempts: ["find"],
    exec_evidence: ["find"],
    exec_events: ["insert"],
    exec_traces: ["insert", "remove"],
    exec_content: ["find", "insert"],
    exec_checkpoints: ["find", "insert"],
    exec_pending: ["find", "insert", "update"],
    exec_models: ["find", "insert", "update"],
    exec_model_results: ["find", "insert"],
    exec_continuity: ["find", "insert", "update"]
  }
} as const satisfies Record<"api" | "publisher" | "execution", Permissions>;

export function pilotMongoRole(database: string, profile: Workload) {
  const role = "agentcontext-pilot-" + profile.workload;
  const permissions = profile.workload === "credential" ? lifecycleReads : ordinary[profile.workload];
  const privilegeMap = new Map<string, readonly string[]>(Object.entries({ ...foundation, ...permissions }));
  if (profile.workload === "credential" && profile.provider === "mongodb") {
    for (const { resource, actions } of secretRoles(database).action) privilegeMap.set(resource.collection, actions);
  }
  return {
    role,
    privileges: [...privilegeMap].map(([collection, actions]) => ({
      resource: { db: database, collection }, actions: [...actions]
    }))
  };
}

const roleIdentity = z.object({ role: z.string(), db: z.string() });
const connection = z.object({ authInfo: z.object({
  authenticatedUsers: z.array(z.object({ user: z.string(), db: z.string() })).length(1),
  authenticatedUserRoles: z.array(roleIdentity),
  authenticatedUserPrivileges: z.array(z.object({
    resource: z.object({ db: z.string(), collection: z.string() }).strict(),
    actions: z.array(z.string()).nonempty()
  }))
}) });
const roleInfo = z.object({ roles: z.array(roleIdentity.extend({
  isBuiltin: z.literal(false), roles: z.array(roleIdentity).length(0), inheritedRoles: z.array(roleIdentity).length(0)
})).length(1) });

/** Verify the principal, role topology and effective grants on the actual pilot connection. */
export async function verifyPilotMongoIsolation(db: Db, identity: Workload & { expectedUsername: string | undefined }) {
  if (!identity.expectedUsername || !pilotMongoUsername.test(identity.expectedUsername)) {
    throw new Error("Invalid expected pilot MongoDB identity");
  }
  const database = db.databaseName;
  const policy = pilotMongoRole(database, identity);
  const status = connection.safeParse(await db.command({ connectionStatus: 1, showPrivileges: true }, { timeoutMS: 5000 }));
  if (!status.success) throw new Error("Unsafe or unavailable pilot MongoDB grants");
  const { authenticatedUsers: [principal], authenticatedUserRoles, authenticatedUserPrivileges } = status.data.authInfo;
  if (principal?.db !== database || principal.user !== identity.expectedUsername) {
    throw new Error("Unexpected pilot MongoDB identity");
  }

  const required = new Map(policy.privileges.map(({ resource, actions }) => [resource.collection, new Set(actions)]));
  for (const { resource, actions } of authenticatedUserPrivileges) {
    const remaining = required.get(resource.collection);
    if (resource.db !== database || !remaining || !actions.every(action => remaining.delete(action))) {
      throw new Error("Unsafe pilot MongoDB privileges");
    }
  }
  if (authenticatedUserRoles.length !== 1 ||
      authenticatedUserRoles[0]?.role !== policy.role || authenticatedUserRoles[0].db !== database) {
    throw new Error("Unexpected pilot MongoDB role");
  }
  // MongoDB permits rolesInfo for a directly granted role without granting viewRole.
  const details = roleInfo.safeParse(await db.command({ rolesInfo: { role: policy.role, db: database } }, { timeoutMS: 5000 }));
  const role = details.success ? details.data.roles[0] : undefined;
  if (role?.role !== policy.role || role.db !== database) throw new Error("Unexpected pilot MongoDB role inheritance");
  if ([...required.values()].some(remaining => remaining.size)) throw new Error("Incomplete pilot MongoDB privileges");
}
