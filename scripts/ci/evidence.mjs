import { policyVersion } from "./policy-identity.mjs";
import { browserShards, fullGroups, requiredJobs, shaPattern, workflowPath } from "./policy.mjs";

export function aggregate({ identity, expected, plan, jobs }) {
  for (const field of ["repository", "pull", "candidate", "base", "policy", "policyVersion", "run", "attempt", "mode"]) {
    if (identity[field] !== expected[field]) throw new Error("Evidence " + field + " mismatch");
  }
  if (identity.policyVersion !== policyVersion || !/^[a-f0-9]{64}$/.test(identity.policy)) {
    throw new Error("Invalid validation policy identity");
  }
  if (!shaPattern.test(identity.candidate) || !shaPattern.test(identity.base) ||
      plan.candidate !== identity.candidate ||
      plan.base !== identity.base || plan.tier !== 3 || JSON.stringify(plan.groups) !== JSON.stringify(fullGroups) ||
      JSON.stringify(plan.shards) !== JSON.stringify(browserShards)) {
    throw new Error("Invalid full validation plan");
  }
  const required = ["prepare", ...requiredJobs(plan.groups, plan.shards)];
  const allowedOther = new Set(["Full acceptance evidence", "Comparison evidence"]);
  const seen = new Map();
  for (const job of jobs) {
    if (seen.has(job.name)) throw new Error("Duplicate job: " + job.name);
    if (!required.includes(job.name) && !allowedOther.has(job.name)) throw new Error("Unexpected job: " + job.name);
    seen.set(job.name, job);
  }
  const results = required.map(name => {
    const job = seen.get(name);
    return {
      name, result: job ? job.conclusion ?? "pending" : "missing",
      url: job?.html_url ?? null,
      seconds: job?.started_at && job?.completed_at
        ? (Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000 : null,
      steps: job?.steps?.map(step => ({ name: step.name, result: step.conclusion })) ?? []
    };
  });
  return { accepted: results.every(job => job.result === "success"), results, required };
}
export function assertRunSource(metadata, { identity, eventName, workflowSha }) {
  // The Actions REST run names the PR head. GITHUB_SHA on pull_request names the test merge.
  const expectedHead = identity.mode === "comparison" ? identity.candidate : workflowSha;
  if (metadata.id !== identity.run || metadata.run_attempt !== identity.attempt ||
      metadata.event !== eventName || metadata.head_sha !== expectedHead || metadata.path !== workflowPath) {
    throw new Error("Workflow attempt or source no longer matches");
  }
}
