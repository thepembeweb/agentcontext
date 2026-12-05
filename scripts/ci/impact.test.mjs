import assert from "node:assert/strict";
import test from "node:test";
import { planGit, planImpact } from "./impact.mjs";
import { browserShards, fullGroups } from "./policy.mjs";

const base = "a".repeat(40);
const candidate = "b".repeat(40);
function pkg(directory, ...uses) {
  return { directory, name: "@agentcontext/" + directory.split("/").at(-1), dependencies: uses.map(name => "@agentcontext/" + name) };
}
const packages = [
  pkg("packages/ports"), pkg("packages/contracts"), pkg("packages/credential-management", "ports"),
  pkg("packages/adapters-secrets-manager", "credential-management"), pkg("packages/adapters-mongodb", "ports"),
  pkg("packages/application", "ports"), pkg("packages/adapters-sqs", "ports"),
  pkg("apps/credential-worker", "contracts", "credential-management"),
  pkg("apps/api", "contracts", "credential-worker", "application", "adapters-sqs", "adapters-mongodb"),
  pkg("packages/api-client", "contracts"), pkg("apps/web", "api-client")
];
const select = (paths, options) => planImpact({ base, candidate, paths, packages, ...options });
for (const [path, expected] of [
  ["docs/new.md", ["offline"]],
  ["packages/application/src/aws-tools.ts", ["offline", "persistence", "credentials", "browser"]],
  ["apps/credential-worker/src/aws-credentials.ts", ["offline", "persistence", "credentials", "browser"]],
  ["apps/credential-worker/src/github/credentials.ts", ["offline", "persistence", "credentials", "browser"]],
  ["packages/credential-management/src/lifecycle.ts", fullGroups],
  ["packages/adapters-secrets-manager/src/provider.ts", fullGroups],
  ["apps/api/src/durable-iam.ts", fullGroups],
  ["packages/application/src/execution-authority.ts", fullGroups],
  ["apps/api/src/knowledge-workspace.ts", ["offline", "knowledge", "browser"]],
  ["packages/application/src/production-ranking.ts", ["offline", "knowledge", "browser"]],
  ["packages/adapters-sqs/src/queue.ts", ["offline", "persistence", "queue", "browser"]],
  ["packages/application/src/task-runtime.ts", ["offline", "persistence", "queue", "credentials", "browser"]],
  ["packages/adapters-mongodb/src/artifact-persistence.ts", ["offline", "persistence", "credentials", "browser"]],
  ["apps/web/src/Card.tsx", ["offline", "browser"]],
  ["packages/contracts/src/index.ts", fullGroups],
  ["tsconfig.base.json", fullGroups],
  ["pnpm-lock.yaml", fullGroups],
  ["packages/adapters-mongodb/src/migrations/registry.ts", fullGroups],
  [".github/workflows/ci.yml", fullGroups],
  ["scripts/ci/impact.mjs", fullGroups],
  ["unexpected.txt", fullGroups]
]) {
  test(path + " selects its required suites", () => {
    const plan = select([path]);
    assert.deepEqual(plan.groups, expected);
    assert.deepEqual(plan.shards, expected.includes("browser") ? browserShards : []);
    assert.ok(plan.groups.every(group => plan.reasons[group].length));
  });
}

test("deleted package files remain attributable, and both sides of renames are unioned", () => {
  assert.deepEqual(select(["apps/web/src/deleted.ts"]).direct, ["@agentcontext/web"]);
  const plan = select(["apps/web/src/after.ts", "packages/application/src/retrieval-before.ts"]);
  assert.ok(plan.groups.includes("knowledge"));
  assert.ok(plan.groups.includes("browser"));
});

test("transitive dependants and prerequisites come from the graph", () => {
  const plan = select(["packages/contracts/src/schema.ts"]);
  assert.deepEqual(plan.direct, ["@agentcontext/contracts"]);
  assert.ok(plan.affected.includes("@agentcontext/web"));
  assert.ok(plan.affected.includes("@agentcontext/api"));
  assert.ok(plan.dependencies.includes("@agentcontext/ports"));
});

test("change order and repeated names do not alter the plan", () => {
  const paths = ["apps/web/src/file with a space.tsx", "packages/application/src/queue-\nwork.ts"];
  assert.deepEqual(select(paths), select([paths[1], paths[0], paths[0]]));
});

test("an explicit full request runs all suites even with no changed paths", () => {
  assert.deepEqual(select([], { full: true }).groups, fullGroups);
  assert.deepEqual(select([]).groups, ["offline"]);
});

test("unreconciled history and planner failures select full scope", () => {
  assert.deepEqual(planGit({ base, candidate, runGit: () => candidate }).groups, fullGroups);
  assert.deepEqual(planGit({ base, candidate, runGit: () => { throw new Error("git failed"); } }).groups, fullGroups);
});

test("invalid inputs, missing dependencies and unregistered packages fail conservatively", () => {
  assert.deepEqual(select([null]).groups, fullGroups);
  assert.deepEqual(select([], { base: "--all" }).groups, fullGroups);
  assert.deepEqual(select([], { packages: [pkg("apps/web", "unavailable")] }).groups, fullGroups);
  assert.deepEqual(select([], { packages: [...packages, pkg("packages/new-adapter")] }).groups, fullGroups);
});
