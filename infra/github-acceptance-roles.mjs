import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { githubAcceptanceRoleDigest,githubAcceptanceRoles } from "../packages/adapters-mongodb/src/github-acceptance-roles.ts";
import { githubAcceptanceFenceRecords,githubIamFenceCollection } from "../packages/adapters-mongodb/src/github-iam-fence.ts";
import { offlineGitHubPlan } from "../apps/credential-worker/src/github/acceptance-plan.ts";

const [database,provider,operation,...extra] = process.argv.slice(2);
if (!database || (operation === "fences" ? extra.length !== 1 : extra.length || (operation && operation !== "digests"))) {
  throw new Error("Expected a dedicated GitHub database, provider, and optional digests or fences <plan> command");
}
const roles = githubAcceptanceRoles(database,provider);
const mongo = provider !== "aws-secrets-manager";
const digest = names => githubAcceptanceRoleDigest(database,names);
if (operation === "fences") {
  const { plan } = offlineGitHubPlan(JSON.parse(await readFile(extra[0],"utf8")));
  if (plan.version !== 2 || plan.provider !== (provider ?? "mongodb")) throw new Error("Expected a matching deployment-bound plan");
  const { organisationId,agentWorkspaceId,knowledgeWorkspaceId } = plan.scope;
  const records = githubAcceptanceFenceRecords(organisationId,[agentWorkspaceId,knowledgeWorkspaceId]);
  console.log(JSON.stringify({ update:githubIamFenceCollection,updates:records.map(({ _id,fence }) =>
    ({ q:{ _id },u:{ $setOnInsert:{ fence } },upsert:true })) },null,2));
} else if (operation === "digests") {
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
