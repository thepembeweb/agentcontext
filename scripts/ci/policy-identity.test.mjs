import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { git } from "./git.mjs";
import { acceptancePolicy, policyDigest, policyVersion } from "./policy-identity.mjs";

const workflow = ".github/workflows/ci-suites.yml";
const composite = ".github/actions/setup-ci/action.yml";
const rootPackage = "package.json";
const workerPackage = "apps/credential-worker/package.json";
const vitest = "apps/credential-worker/vitest.integration.config.ts";
const playwright = "apps/web/playwright.config.ts";
const provider = "apps/credential-worker/test/run-mongo-provider.mjs";
const rootScripts = {
  test: "turbo run test", "test:contract": "pnpm --filter @agentcontext/contracts test",
  mongo: "pnpm --filter @agentcontext/adapters-mongodb operator"
};
const workerScripts = { test: "vitest run src", "test:provider": "node test/run-mongo-provider.mjs" };
const manifest = (scripts, metadata = {}) => JSON.stringify({ name: "fixture", ...metadata, scripts });
const twoProviders = "export const providers = ['mongodb', 'aws-secrets-manager'];";
const initialFiles = {
  [workflow]: "name: Validation suites\n",
  [composite]: "name: Setup CI\n",
  ".github/workflows/ci.yml": "name: Legacy CI\n",
  ".github/workflows/ci-acceptance.yml": "name: Acceptance\n",
  ".github/workflows/ci-development.yml": "name: Development\n",
  "scripts/ci/impact.mjs": "export const plan = () => ['all'];",
  "scripts/ci/policy.mjs": "export const required = ['offline'];",
  "scripts/ci/evidence.mjs": "export const required = (jobs) => jobs.every(Boolean);",
  "turbo.json": '{"tasks":{"test":{"cache":false}}}',
  [rootPackage]: manifest(rootScripts),
  [workerPackage]: manifest(workerScripts),
  "pnpm-workspace.yaml": 'packages:\n  - "apps/*"\n  - "packages/*"\n',
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  [vitest]: "export default { test: { include: ['test/*.integration.ts'], exclude: [] } };",
  [playwright]: "export default { projects: [{name: 'mock'}, {name: 'simulated'}], testMatch: '**/*.spec.ts' };",
  [provider]: twoProviders,
  "apps/credential-worker/test/fixture.ts": "export const mode = 'aws-secrets-manager';",
  "packages/adapters-mongodb/test/secret-isolation.ts": "export const isolation = true;",
  "packages/adapters-mongodb/src/operator.ts": "export const commands = ['apply', 'validate'];",
  "compose.secrets.yml": "services: {secrets: {image: emulator}}",
  "infra/secrets/workload-policies.json": '{"isolation":true}',
  "apps/api/scripts/e2e-server.ts": "export const testMode = 'simulated';",
  "packages/domain/src/connector-management.ts": "export const ordinary = true;",
  "packages/domain/src/connector-governance.test.ts": "export const ordinaryTest = true;",
  "apps/credential-worker/test/aws-setup.integration.ts": "export const ordinaryIntegrationTest = true;",
  "apps/web/tests/agents.spec.ts": "export const ordinaryBrowserTest = true;",
  "docs/guide.md": "# Initially accepted"
};

const temp = realpathSync(tmpdir());
let directory;
let runGit;
let base;
let baselinePolicy;
function commit(parent, updates) {
  if (parent) runGit(["read-tree", parent]);
  const source = join(directory, "fixture-input");
  for (const [path, content, mode = "100644"] of updates) {
    if (content === null) {
      runGit(["update-index", "--force-remove", "--", path]);
      continue;
    }
    writeFileSync(source, content);
    const blob = runGit(["hash-object", "-w", "--no-filters", source]).trim();
    runGit(["update-index", "--add", "--cacheinfo", mode, blob, path]);
  }
  const tree = runGit(["write-tree"]).trim();
  return runGit(["-c", "user.name=Policy fixture", "-c", "user.email=policy@example.invalid",
    "commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "Policy fixture"]).trim();
}

test.before(() => {
  directory = mkdtempSync(join(temp, "agentcontext-ci-policy-"));
  runGit = args => git(args, directory);
  runGit(["init", "--quiet", "--object-format=sha1"]);
  base = commit(null, Object.entries(initialFiles));
  baselinePolicy = policyDigest(base, runGit);
});

test.after(() => {
  if (directory && dirname(directory) === temp) rmSync(directory, { recursive: true, force: true });
});

for (const [name, path, contents] of [
  ["workflow definition", workflow, "name: A different workflow\n"],
  ["composite action", composite, "name: Different setup\n"],
  ["impact planner", "scripts/ci/impact.mjs", "export const plan = () => [];"],
  ["required aggregation", "scripts/ci/evidence.mjs", "export const required = () => false;"],
  ["Turbo execution", "turbo.json", '{"tasks":{"test":{"cache":true}}}'],
  ["root test command", rootPackage, manifest({ ...rootScripts, test: "turbo run test --filter=web" })],
  ["workspace test command", workerPackage, manifest({ ...workerScripts, test: "vitest run test" })],
  ["required command removal", rootPackage, manifest({ test: rootScripts.test, mongo: rootScripts.mongo })],
  ["no-op test substitution", workerPackage, manifest({ ...workerScripts, test: "node -e \"0\"" })],
  ["Vitest include change", vitest, "export default { test: { include: ['test/one.integration.ts'], exclude: [] } };"],
  ["Vitest exclude change", vitest, "export default { test: { include: ['test/*.integration.ts'], exclude: ['**/security.*'] } };"],
  ["Vitest config addition", "apps/api/vitest.additional.config.ts", "export default {};"],
  ["Vitest config deletion", vitest, null],
  ["Playwright project", playwright, "export default { projects: [{name: 'mock'}], testMatch: '**/*.spec.ts' };"],
  ["browser shard configuration", workflow, "name: Validation suites\n# Different matrix: one shard per mode"],
  ["browser test selection", playwright, "export default { projects: [{name: 'mock'}, {name: 'simulated'}], testMatch: '**/agents.spec.ts' };"],
  ["provider launcher", provider, "export const command = 'vitest different-config';"],
  ["provider matrix", provider, "export const providers = ['mongodb'];"],
  ["new provider launcher", "apps/credential-worker/test/run-new-provider.mjs", twoProviders],
  ["provider fixture mode", "apps/credential-worker/test/fixture.ts", "export const mode = 'mongodb';"],
  ["isolation launcher", "packages/adapters-mongodb/test/secret-isolation.ts", "export const isolation = false;"],
  ["Compose services", "compose.secrets.yml", "services: {mongodb: {image: mongo}}"],
  ["fixture infrastructure", "infra/secrets/workload-policies.json", '{"isolation":false}'],
  ["migration validation launcher", "packages/adapters-mongodb/src/operator.ts", "export const commands = ['apply'];"],
  ["migration validation command", rootPackage, manifest({ ...rootScripts, mongo: "pnpm --filter @agentcontext/api dev" })],
  ["browser server setup", "apps/api/scripts/e2e-server.ts", "export const testMode = 'mock';"],
  ["conservative workspace metadata", workerPackage, manifest(workerScripts, { description: "Updated metadata" })],
  ["dependency resolution", "pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters: {}\n"]
]) {
  test(name + " changes the policy of the Git commit", () => {
    const updated = commit(base, [[path, contents]]);
    assert.notEqual(policyDigest(updated, runGit), baselinePolicy);
  });
}

test("renaming a launcher without changing its bytes changes policy identity", () => {
  const renamed = commit(base, [[provider, null], ["apps/credential-worker/test/run-renamed-provider.mjs", twoProviders]]);
  assert.notEqual(policyDigest(renamed, runGit), baselinePolicy);
});

test("ordinary source, test implementations and docs retain accepted policy", () => {
  const ordinary = commit(base, [
    ["packages/domain/src/connector-management.ts", "export const ordinary = false;"],
    ["packages/domain/src/connector-governance.test.ts", "export const ordinaryTest = false;"],
    ["apps/credential-worker/test/aws-setup.integration.ts", "export const ordinaryIntegrationTest = false;"],
    ["apps/web/tests/agents.spec.ts", "export const ordinaryBrowserTest = false;"],
    ["docs/guide.md", "# New prose"]
  ]);
  assert.deepEqual(acceptancePolicy({ mode: "acceptance", candidate: ordinary, base }, runGit),
    { policy: baselinePolicy, policyVersion });
});

test("policy additions, deletions and substitutions require comparison under the trusted main policy", () => {
  for (const edits of [
    [["apps/web/playwright.additional.config.ts", "export default {};"]],
    [[vitest, null]],
    [[provider, "export const providers = [];"]]
  ]) {
    const candidate = commit(base, edits);
    assert.throws(() => acceptancePolicy({ mode: "acceptance", candidate, base }, runGit), /CI policy changed/);
    const receipt = acceptancePolicy({ mode: "comparison", candidate, base }, runGit);
    assert.deepEqual(receipt, { policy: policyDigest(candidate, runGit), policyVersion });
    assert.notEqual(receipt.policy, baselinePolicy);
  }
});

test("a governed comparison can use a legacy base without the new workflow", () => {
  const legacy = commit(base, [[".github/workflows/ci-acceptance.yml", null]]);
  const candidate = commit(legacy, [[".github/workflows/ci-acceptance.yml", initialFiles[".github/workflows/ci-acceptance.yml"]]]);
  assert.equal(acceptancePolicy({ mode: "comparison", candidate, base: legacy }, runGit).policy, baselinePolicy);
  assert.throws(() => acceptancePolicy({ mode: "acceptance", candidate, base: legacy }, runGit), /Missing required/);
});

test("policy digest ignores worktree changes and Git tree traversal order", () => {
  writeFileSync(join(directory, rootPackage), "Uncommitted package edit");
  assert.equal(policyDigest(base, runGit), baselinePolicy);
  const reverseGit = args => {
    const response = runGit(args);
    if (args[0] !== "ls-tree") return response;
    return response.split("\0").filter(Boolean).reverse().join("\0") + "\0";
  };
  assert.equal(policyDigest(base, reverseGit), baselinePolicy);
});

test("missing or malformed required inputs, symlinks and non-commit objects fail closed", () => {
  const missing = commit(base, [[rootPackage, null]]);
  const malformed = commit(base, [[rootPackage, '{"scripts":[]}']]);
  const invalidJson = commit(base, [[rootPackage, "not JSON"]]);
  const symlink = commit(base, [[provider, "fixture.ts", "120000"]]);
  const tree = runGit(["rev-parse", base + "^{tree}"]).trim();
  assert.throws(() => policyDigest(missing, runGit), /Missing required/);
  assert.throws(() => policyDigest(malformed, runGit), /Invalid required.*metadata/);
  assert.throws(() => policyDigest(invalidJson, runGit), SyntaxError);
  assert.throws(() => policyDigest(symlink, runGit), /regular Git blob/);
  assert.throws(() => policyDigest(tree, runGit), /Invalid validation policy commit/);
  assert.throws(() => policyDigest("--all", runGit), /Invalid validation policy commit/);
});
test("the policy hash ignores local Git replacement refs", () => {
  const replacement = commit(base, [[workflow, "name: Replaced workflow"]]);
  runGit(["replace", base, replacement]);
  try {
    assert.equal(policyDigest(base, runGit), baselinePolicy);
    assert.notEqual(policyDigest(replacement, runGit), baselinePolicy);
  } finally {
    runGit(["replace", "-d", base]);
  }
});
