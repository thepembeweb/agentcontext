import { createHash } from "node:crypto";
import { githubAcceptanceRoles } from "../packages/adapters-mongodb/src/github-acceptance-roles.ts";

const [database,provider,...extra] = process.argv.slice(2);
if (!database || extra.length) throw new Error("Expected a dedicated GitHub acceptance database and optional provider");
console.log(JSON.stringify(Object.entries(githubAcceptanceRoles(database,provider)).map(([role,privileges]) => {
  const createRole = { createRole: role,privileges,roles: [] };
  return { role,sha256: createHash("sha256").update(JSON.stringify(createRole)).digest("hex"),createRole };
}),null,2));
