import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
const [, selector] = workflow.match(/node --input-type=module <<'NODE'\r?\n([\s\S]+?)\r?\n +NODE/);
const repository = "example/agentcontext";
const head = "a".repeat(40);
const main = "b".repeat(40);
const accelerated = "accelerated-pilot";
const push = { forced: false, created: false };
const pull = {
  base: { ref: "main" },
  head: { sha: head, repo: { full_name: repository } },
  labels: [{ name: "ci:eng-002" }]
};

function runSelector(t, { mode, event, payload = {}, ref = "refs/heads/main", suite = "", candidate = "" }) {
  const folder = mkdtempSync(join(tmpdir(), "eng002-ci-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const eventPath = join(folder, "event.json");
  const outputPath = join(folder, "output");
  const summaryPath = join(folder, "summary");
  writeFileSync(eventPath, JSON.stringify(payload));
  const result = spawnSync(process.execPath, ["--input-type=module"], {
    input: selector,
    encoding: "utf8",
    env: {
      ...process.env,
      VALIDATION_MODE: mode ?? "",
      REQUESTED_SUITE: suite,
      REQUESTED_SHA: candidate,
      GITHUB_EVENT_NAME: event,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: outputPath,
      GITHUB_STEP_SUMMARY: summaryPath,
      GITHUB_REF: ref,
      GITHUB_REPOSITORY: repository,
      GITHUB_SHA: main
    }
  });
  if (result.status !== 0) return { error: result.stderr };
  const output = readFileSync(outputPath, "utf8");
  const summary = readFileSync(summaryPath, "utf8");
  return { output, summary, warnings: result.stderr };
}

test("missing, standard and invalid modes retain automatic full validation", t => {
  for (const mode of [undefined, "standard", "Accelerated-Pilot", "typo"]) {
    const result = runSelector(t, { mode, event: "pull_request", payload: { pull_request: pull } });
    assert.equal(result.output, "defer=false\nsuite=full\n");
    assert.match(result.summary, new RegExp(head));
    assert.match(result.summary, /Standard validation/);
    if (mode && mode !== "standard") assert.match(result.warnings, /Unknown CI_VALIDATION_MODE/);
  }
});

test("accelerated mode marks eligible PR heads and normal main pushes as deferred", t => {
  for (const [event, payload, expected] of [
    ["pull_request", { pull_request: pull }, head],
    ["push", push, main]
  ]) {
    const result = runSelector(t, { mode: accelerated, event, payload });
    assert.equal(result.output, "defer=true\nsuite=full\n");
    assert.match(result.summary, new RegExp(expected));
    assert.match(result.summary, /Legacy full validation is incomplete/);
  }
});

test("accelerated mode keeps unrelated PRs, forks, releases and irregular pushes in standard scope", t => {
  for (const options of [
    { event: "pull_request", payload: { pull_request: { ...pull, labels: [] } } },
    { event: "pull_request", payload: { pull_request: { ...pull, base: { ref: "release" } } } },
    { event: "pull_request", payload: { pull_request: { ...pull, head: { ...pull.head, repo: { full_name: "other/fork" } } } } },
    { event: "push", payload: push, ref: "refs/heads/release" },
    { event: "push", payload: { ...push, forced: true } },
    { event: "push", payload: { ...push, created: true } },
    { event: "push" },
    { event: "release" }
  ]) {
    assert.equal(runSelector(t, { mode: accelerated, ...options }).output, "defer=false\nsuite=full\n");
  }
});

test("manual full and targeted dispatches run the requested scope in accelerated mode", t => {
  for (const suite of ["", "full", "offline", "mongodb", "secret-management"]) {
    const result = runSelector(t, { mode: accelerated, event: "workflow_dispatch", suite, candidate: main });
    assert.equal(result.output, "defer=false\nsuite=" + (suite || "full") + "\n");
    assert.match(result.summary, new RegExp(main));
  }
  assert.match(runSelector(t, { event: "workflow_dispatch", candidate: head }).error, /exact candidate/);
  assert.match(runSelector(t, { event: "workflow_dispatch", suite: "unknown" }).error, /Unknown legacy validation suite/);
});

test("restoring standard mode restores the complete automatic main run", t => {
  const event = { event: "push", payload: push };
  assert.equal(runSelector(t, { ...event, mode: accelerated }).output, "defer=true\nsuite=full\n");
  for (const mode of [undefined, "standard"]) {
    assert.equal(runSelector(t, { ...event, mode }).output, "defer=false\nsuite=full\n");
  }
});

test("both hosted offline workflows require the complete pilot validation command", () => {
  const path = new URL("../../infra/pilot/package.json", import.meta.url);
  const { scripts } = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(scripts.verify.split(" && "), [
    "pnpm build", "pnpm test", "pnpm test:readiness", "pnpm review", "node scripts/verify-review.mjs"
  ]);
  assert.equal(scripts.test, "tsx --test test/*.test.ts");
  assert.equal(scripts["test:readiness"], "tsc -p tsconfig.operations.json && tsx --test operations/readiness.test.ts");
  assert.match(scripts.review, /^cdk synth --strict --no-lookups /);

  const comparison = readFileSync(new URL("../../.github/workflows/ci-suites.yml", import.meta.url), "utf8");
  for (const source of [workflow, comparison]) {
    const offline = source.match(/^ {2}offline:\r?\n(?:(?: {4}.*|)\r?\n)+/m)?.[0];
    assert.ok(offline);
    assert.match(offline, / {6}- name: Validate pilot CDK and reviewed CloudFormation\r?\n {8}run: \|\r?\n {10}pnpm --dir infra\/pilot install --ignore-workspace --frozen-lockfile\r?\n {10}pnpm --dir infra\/pilot verify\r?\n/);
    assert.match(offline, /pnpm install --frozen-lockfile|uses: \.\/\.github\/actions\/setup-ci/);
  }
});
