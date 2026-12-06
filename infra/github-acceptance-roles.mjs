import { createHash } from "node:crypto";
import { githubAcceptanceRoleDigest,githubAcceptanceRoles } from "../packages/adapters-mongodb/src/github-acceptance-roles.ts";

const [database,provider,operation,...extra] = process.argv.slice(2);
if (!database || extra.length || (operation !== undefined && operation !== "digests")) {
  throw new Error("Expected a dedicated GitHub acceptance database, optional provider and optional digests command");
}
const roles = githubAcceptanceRoles(database,provider);
const mongo = provider !== "aws-secrets-manager";
const digest = names => githubAcceptanceRoleDigest(database,names);
if (operation === "digests") {
  const protectedRoles = [
    digest(["github-acceptance-management",...(mongo ? ["github-acceptance-vault-admission"] : [])]),
    digest(["github-acceptance-action",...(mongo ? ["github-acceptance-vault-reader"] : [])]),
    digest(["github-acceptance-authentication"])
  ];
  console.log(JSON.stringify({
    ordinary: digest(["github-acceptance-ordinary"]),
    protectedWorker: createHash("sha256").update(JSON.stringify(protectedRoles)).digest("hex")
  },null,2));
} else console.log(JSON.stringify(Object.entries(roles).map(([role,privileges]) => {
  const createRole = { createRole: role,privileges,roles: [] };
  return { role,sha256: createHash("sha256").update(JSON.stringify(createRole)).digest("hex"),createRole };
}),null,2));
