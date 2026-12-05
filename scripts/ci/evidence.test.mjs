import assert from "node:assert/strict";
import test from "node:test";
import { aggregate } from "./evidence.mjs";
import { browserShards, fullGroups, requiredJobs } from "./policy.mjs";

const identity = {
  repository: "thepembeweb/agentcontext", pull: 80, candidate: "a".repeat(40),
  base: "b".repeat(40), policy: "c".repeat(64), run: 90, attempt: 2, mode: "acceptance"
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
  ["candidate", "d".repeat(40)], ["base", "e".repeat(40)], ["policy", "f".repeat(64)], ["attempt", 1], ["mode", "comparison"]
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
