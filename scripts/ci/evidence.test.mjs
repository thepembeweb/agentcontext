import assert from "node:assert/strict";
import test from "node:test";
import { aggregate, assertRunSource } from "./evidence.mjs";
import { browserShards, fullGroups, requiredJobs } from "./policy.mjs";
import { policyVersion } from "./policy-identity.mjs";

const identity = {
  repository: "thepembeweb/agentcontext", pull: 80, candidate: "a".repeat(40),
  base: "b".repeat(40), policy: "c".repeat(64), policyVersion, run: 90, attempt: 2, mode: "acceptance"
};
const plan = { candidate: identity.candidate, base: identity.base, tier: 3, groups: fullGroups, shards: browserShards };
const completed = ["prepare", ...requiredJobs(fullGroups, browserShards)].map(name => ({ name, conclusion: "success" }));
const verify = (overrides = {}) => aggregate({ identity, expected: identity, plan, jobs: completed, ...overrides });
test("passes only when all required jobs passed, regardless of the evidence job status", () => {
  assert.equal(verify().accepted, true);
  assert.equal(verify({ jobs: [...completed, { name: "Full acceptance evidence", conclusion: "skipped" }] }).accepted, true);
});
for (const conclusion of ["failure", "cancelled", "skipped", null]) {
  test("required result " + conclusion + " fails closed", () => {
    const jobs = [{ name: "prepare", conclusion }, ...completed.slice(1)];
    assert.equal(verify({ jobs }).accepted, false);
  });
}
for (const missing of ["suites / knowledge", "suites / credentials", "suites / browser (mock-2)"]) {
  test("missing " + missing + " fails closed", () => {
    const result = verify({ jobs: completed.filter(job => job.name !== missing) });
    assert.equal(result.accepted, false);
    assert.ok(result.results.some(job => job.name === missing && job.result === "missing"));
  });
}
for (const [field, value] of [
  ["candidate", "d".repeat(40)], ["base", "e".repeat(40)], ["policy", "f".repeat(64)], ["policyVersion", policyVersion - 1], ["attempt", 1], ["mode", "comparison"]
]) {
  test("mismatched " + field + " rejects old or unrelated evidence", () => {
    assert.throws(() => verify({ expected: { ...identity, [field]: value } }), /mismatch/);
  });
}
test("invalid, empty or fast-only plans cannot be accepted", () => {
  for (const override of [{ tier: 1 }, { groups: [] }, { shards: ["mock-1"] }]) {
    assert.throws(() => verify({ plan: { ...plan, ...override } }), /Invalid/);
  }
  assert.throws(() => requiredJobs([], []), /Invalid/);
});
test("duplicate job identities and unexpected matrix results are invalid", () => {
  assert.throws(() => verify({ jobs: [...completed, completed[0]] }), /Duplicate/);
  assert.throws(() => verify({ jobs: [...completed, { name: "suites / browser (mock-3)", conclusion: "success" }] }), /Unexpected/);
});
test("PR comparison binds the Actions run to the PR head rather than the synthetic test merge", () => {
  const source = {
    id: identity.run, run_attempt: identity.attempt, event: "pull_request", head_sha: identity.candidate,
    path: ".github/workflows/ci-acceptance.yml"
  };
  const context = { identity: { ...identity, mode: "comparison" }, eventName: "pull_request", workflowSha: "d".repeat(40) };
  assert.doesNotThrow(() => assertRunSource(source, context));
  assert.throws(() => assertRunSource({ ...source, head_sha: context.workflowSha }, context), /no longer matches/);
});

test("maintainer dispatch uses the trusted workflow commit and rejects old attempts or other workflows", () => {
  const source = {
    id: identity.run, run_attempt: identity.attempt, event: "workflow_dispatch", head_sha: identity.base,
    path: ".github/workflows/ci-acceptance.yml"
  };
  const context = { identity, eventName: "workflow_dispatch", workflowSha: identity.base };
  assert.doesNotThrow(() => assertRunSource(source, context));
  assert.throws(() => assertRunSource({ ...source, run_attempt: 1 }, context), /no longer matches/);
  assert.throws(() => assertRunSource({ ...source, path: ".github/workflows/ci-development.yml" }, context), /no longer matches/);
});
test("earlier or missing policy metadata cannot be accepted even when both identity inputs agree", () => {
  for (const earlier of [
    { ...identity, policyVersion: undefined },
    { ...identity, policyVersion: policyVersion - 1 },
    { ...identity, policy: undefined }
  ]) {
    assert.throws(() => verify({ identity: earlier, expected: earlier }), /Invalid validation policy identity/);
  }
});
