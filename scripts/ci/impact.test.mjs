import assert from "node:assert/strict";
import test from "node:test";
import { git } from "./git.mjs";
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
  ["packages/application/src/aws-tools.ts", fullGroups],
  ["apps/credential-worker/src/aws-credentials.ts", ["offline", "persistence", "credentials", "browser"]],
  ["apps/credential-worker/src/github/credentials.ts", ["offline", "persistence", "credentials", "browser"]],
  ["packages/credential-management/src/lifecycle.ts", fullGroups],
  ["packages/adapters-secrets-manager/src/provider.ts", fullGroups],
  ["apps/api/src/durable-iam.ts", fullGroups],
  ["packages/application/src/execution-authority.ts", fullGroups],
  ["apps/api/src/scripted-knowledge.ts", ["offline", "knowledge", "browser"]],
  ["packages/application/src/production-ranking.ts", fullGroups],
  ["packages/adapters-sqs/src/queue.ts", ["offline", "persistence", "queue", "browser"]],
  ["packages/application/src/task-runtime.ts", fullGroups],
  ["packages/adapters-mongodb/src/task-artifacts.ts", fullGroups],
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

const workspaceHead = git(["rev-parse", "HEAD"]).trim();
const tracked = new Set(git(["ls-tree", "-r", "-z", "--name-only", workspaceHead]).split("\0"));
const snapshotReads = new Map();
function workspacePlan(path) {
  return planGit({
    base: workspaceHead, candidate: workspaceHead,
    // Simulate one path edit against the actual committed pnpm package graph.
    runGit: args => {
      if (args[0] === "diff") return path + "\0";
      const key = JSON.stringify(args);
      if (!snapshotReads.has(key)) snapshotReads.set(key, git(args));
      return snapshotReads.get(key);
    }
  });
}
const wholePlatform = [
  "packages/domain/src/connector-management.ts",
  "packages/domain/src/connector-governance.ts",
  "packages/domain/src/connector-scope.ts",
  "packages/domain/src/aws-connector.ts",
  "packages/domain/src/identity.ts",
  "packages/domain/src/approval.ts",
  "packages/domain/src/tool-policy.ts",
  "packages/domain/src/production-retrieval.ts",
  "packages/credential-management/src/action.ts",
  "packages/ports/src/connector-management.ts",
  "packages/application/src/resource-grants.ts",
  "packages/application/src/trigger-authority.ts",
  "packages/application/src/execution-worker.ts",
  "packages/application/src/production-ranking.ts"
];
for (const path of wholePlatform) {
  test(path + " has full shared security and runtime impact in the real graph", () => {
    assert.ok(tracked.has(path), "Expected a real repository path");
    const plan = workspacePlan(path);
    assert.deepEqual(plan.groups, fullGroups);
    assert.match(plan.fallback, /Shared runtime or security package/);
    assert.ok(plan.affected.includes("@agentcontext/api"));
  });
}

test("domain changes reach worker custody, Mongo authorization, retrieval and durable tasks transitively", () => {
  const plan = workspacePlan("packages/domain/src/connector-management.ts");
  assert.deepEqual(plan.direct, ["@agentcontext/domain"]);
  assert.ok(plan.reasons.credentials.includes("Affected integration consumer: @agentcontext/credential-worker"));
  assert.ok(plan.reasons.persistence.includes("Affected integration consumer: @agentcontext/adapters-mongodb"));
  assert.ok(plan.reasons.knowledge.includes("Affected integration consumer: @agentcontext/adapters-openai"));
  assert.ok(plan.reasons.queue.includes("Affected integration consumer: @agentcontext/adapters-aws-runtime"));
});

test("shared execution and retrieval changes retain consumer reasons without direct adapter changes", () => {
  const execution = workspacePlan("packages/application/src/execution-worker.ts");
  assert.ok(execution.reasons.credentials.includes("Affected integration consumer: @agentcontext/credential-worker"));
  assert.ok(execution.groups.includes("queue"));
  const retrieval = workspacePlan("packages/ports/src/production-retrieval.ts");
  assert.ok(retrieval.reasons.knowledge.includes("Affected integration consumer: @agentcontext/adapters-openai"));
});

for (const name of ["domain", "contracts", "ports", "application", "transport", "agent-framework",
  "adapters-mock", "adapters-mongodb", "demo-runtime", "mock-handlers", "credential-management", "adapters-secrets-manager", "rest-core", "rest-open-api"]) {
  test("unclassified " + name + " modules fail conservatively", () => {
    const path = "packages/" + name + "/src/new-module.ts";
    const plan = workspacePlan(path);
    assert.deepEqual(plan.groups, fullGroups);
    assert.equal(plan.fallback, "Shared runtime or security package changed: @agentcontext/" + name);
  });
}

for (const [path, groups] of [
  ["apps/credential-worker/src/aws-credentials.ts", ["offline", "persistence", "credentials", "browser"]],
  ["apps/credential-worker/src/github/onboarding.ts", ["offline", "persistence", "credentials", "browser"]],
  ["apps/api/src/scripted-knowledge.ts", ["offline", "knowledge", "browser"]],
  ["apps/credential-worker/src/github/action.ts", ["offline", "persistence", "credentials", "browser"]],
  ["apps/api/src/durable-knowledge.ts", ["offline", "persistence", "knowledge", "credentials", "browser"]],
  ["packages/adapters-sqs/src/index.ts", ["offline", "persistence", "queue", "browser"]],
  ["apps/web/src/task-card.tsx", ["offline", "browser"]],
  ["docs/engineering/eng-001-validation-inventory.md", ["offline"]]
]) {
  test(path + " preserves a useful scoped plan on the actual graph", () => {
    assert.ok(tracked.has(path), "Expected a real repository path");
    const plan = workspacePlan(path);
    assert.equal(plan.fallback, null);
    assert.deepEqual(plan.groups, groups);
  });
}

test("a new Vitest config and provider launcher select the full comparison scope", () => {
  for (const path of ["apps/api/vitest.extra.config.ts", "apps/credential-worker/test/run-new-provider.mjs"]) {
    const plan = workspacePlan(path);
    assert.deepEqual(plan.groups, fullGroups);
    assert.equal(plan.fallback, "Validation policy input changed: " + path);
  }
});
test("domain selects full validation even without the contracts dependency edge", () => {
  const plan = select(["packages/domain/src/connector-management.ts"],
    { packages: [pkg("packages/domain"), pkg("apps/api", "domain")] });
  assert.deepEqual(plan.groups, fullGroups);
  assert.deepEqual(plan.affected, ["@agentcontext/api", "@agentcontext/domain"]);
  assert.match(plan.fallback, /Shared runtime or security package/);
});

test("a suggestive filename cannot make an unreviewed shared API source narrow", () => {
  const plan = workspacePlan("apps/api/src/knowledge-authorization.ts");
  assert.deepEqual(plan.groups, fullGroups);
  assert.match(plan.fallback, /Unclassified shared runtime boundary/);
});
