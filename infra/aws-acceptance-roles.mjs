import { createHash } from "node:crypto";
import { awsAcceptanceRoles } from "../packages/adapters-mongodb/src/secret-roles.ts";

const [database,provider,...extra] = process.argv.slice(2);
if (extra.length || !database) throw new Error("Expected acceptance database and optional selected provider");
const result = Object.entries(awsAcceptanceRoles(database,provider)).map(([role,privileges]) => {
  const createRole = { createRole: role,privileges,roles: [] };
  return { role,sha256: createHash("sha256").update(JSON.stringify(createRole)).digest("hex"),createRole };
});
console.log(JSON.stringify(result,null,2));
