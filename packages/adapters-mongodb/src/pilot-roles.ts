import type { Db } from "mongodb";
import { z } from "zod";
import { secretRoles } from "./secret-roles";

type Workload = "api" | "publisher" | "execution" | "credential";
type Provider = "mongodb" | "aws-secrets-manager";
const vault = new Set(["secret_material", "secret_vault", "secret_vault_fence", "secret_material_metadata"]);
const lifecycle = new Set([
  "schema_control", "connector_credentials", "connector_credential_operations", "connector_credential_versions",
  "connector_credential_grants", "connector_activations", "connector_shares", "aws_connector_setups",
  "github_connector_setups", "github_verified_coverage", "atlassian_connector_setups", "atlassian_oauth_attempts"
]);
const readOnly = new Set(["find", "listCollections", "listIndexes"]);
const dataActions = new Set([...readOnly, "insert", "update", "remove"]);
const connection = z.object({ authInfo: z.object({
  authenticatedUsers: z.array(z.object({ user: z.string().min(1), db: z.string() })).length(1),
  authenticatedUserPrivileges: z.array(z.object({
    resource: z.object({ db: z.string(), collection: z.string() }).strict(),
    actions: z.array(z.string()).nonempty()
  }))
}) });

/** Check effective grants, including inherited roles, on the actual pilot connection. */
export async function verifyPilotMongoIsolation(db: Db, workload: Workload, provider?: Provider) {
  const status = connection.safeParse(await db.command({ connectionStatus: 1, showPrivileges: true }, { timeoutMS: 5000 }));
  if (!status.success || status.data.authInfo.authenticatedUsers[0]?.db !== db.databaseName) {
    throw new Error("Pilot MongoDB identity unavailable");
  }
  const required = new Map<string, readonly string[]>();
  required.set("", ["listCollections", "listIndexes"]);
  required.set("schema_control", ["find"]);
  if (workload === "credential") {
    required.set("connector_credential_operations", ["find"]);
    required.set("connector_credential_versions", ["find"]);
    if (provider === "mongodb") {
      for (const { resource, actions } of secretRoles(db.databaseName).action) required.set(resource.collection, actions);
    }
  }
  if (workload === "publisher") {
    required.set("exec_outbox", ["find", "update"]);
    required.set("exec_records", ["find"]);
  }
  const observed = new Map<string, Set<string>>();
  for (const { resource, actions } of status.data.authInfo.authenticatedUserPrivileges) {
    const { collection } = resource;
    const allowed = required.get(collection);
    const constrained = workload === "credential" || workload === "publisher" || vault.has(collection) || collection === "";
    const found = observed.get(collection) ?? new Set<string>();
    for (const action of actions) {
      if (resource.db !== db.databaseName || !dataActions.has(action) ||
          (constrained && !allowed?.includes(action)) || (lifecycle.has(collection) && !readOnly.has(action))) {
        throw new Error("Unsafe pilot MongoDB privileges");
      }
      found.add(action);
    }
    observed.set(collection, found);
  }
  for (const [collection, actions] of required) {
    if (!actions.every(action => observed.get(collection)?.has(action))) throw new Error("Incomplete pilot MongoDB privileges");
  }
}
