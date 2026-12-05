import { appendFileSync, readFileSync } from "node:fs";
import { browserShards, fullGroups, requiredJobs } from "./policy.mjs";

const env = process.env;
const plan = JSON.parse(env.CI_PLAN);
const pull = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")).pull_request;
if (plan.candidate !== pull.head.sha || plan.base !== pull.base.sha) throw new Error("Development plan SHA mismatch");
const required = requiredJobs(plan.groups, plan.shards);
const all = requiredJobs(fullGroups, browserShards);
const root = env.GITHUB_API_URL + "/repos/" + env.GITHUB_REPOSITORY + "/actions/runs/" + env.GITHUB_RUN_ID;
const headers = { Authorization: "Bearer " + env.GH_TOKEN, Accept: "application/vnd.github+json" };
const jobs = new Map();
for (let page = 1; ; page++) {
  const address = root + "/attempts/" + env.GITHUB_RUN_ATTEMPT + "/jobs?per_page=100&page=" + page;
  const response = await fetch(address, { headers, redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error("Could not verify selected jobs (" + response.status + ")");
  const data = await response.json();
  for (const job of data.jobs) {
    if (!job.name.startsWith("suites / ")) continue;
    if (jobs.has(job.name) || (!required.includes(job.name) &&
        !(job.conclusion === "skipped" && (all.includes(job.name) || job.name === "suites / browser")))) {
      throw new Error("Unexpected or duplicate job: " + job.name);
    }
    jobs.set(job.name, job);
  }
  if (data.jobs.length < 100) break;
}
let seconds = 0;
let passed = true;
for (const name of required) {
  const job = jobs.get(name);
  passed &&= job?.conclusion === "success";
  if (job?.started_at && job?.completed_at) seconds += (Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000;
  appendFileSync(env.GITHUB_STEP_SUMMARY, "- " + name + " " + (job?.conclusion ?? "missing or pending") + "\n");
}
appendFileSync(env.GITHUB_STEP_SUMMARY, "\nSelected suites used " + (seconds / 60).toFixed(2) + " runner minutes.\n");
if (!passed) throw new Error("One or more selected suites did not pass");
