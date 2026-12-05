import { appendFileSync, writeFileSync } from "node:fs";
import { aggregate } from "./evidence.mjs";
import { emitPlan, event, git, planGit, policyDigest } from "./impact.mjs";
import { shaPattern, workflowPath } from "./policy.mjs";

const env = process.env;
const repository = env.GITHUB_REPOSITORY;
const api = env.GITHUB_API_URL + "/repos/" + repository;
const run = Number(env.GITHUB_RUN_ID);
const attempt = Number(env.GITHUB_RUN_ATTEMPT);

async function get(path) {
  const response = await fetch(api + path, {
    headers: { Authorization: "Bearer " + env.GH_TOKEN, Accept: "application/vnd.github+json" },
    redirect: "error",
    signal: AbortSignal.timeout(30_000)
  });
  if (!response.ok) throw new Error("GitHub metadata request failed (" + response.status + ")");
  return response.json();
}

async function current({ mode, pull, base, candidate }) {
  const main = await get("/git/ref/heads/main");
  if (main.object.sha !== base) throw new Error("Accepted main moved. Reconcile and request a new full run.");
  if (!pull) return;
  const pr = await get("/pulls/" + pull);
  if (pr.state !== "open" || pr.base.ref !== "main" || pr.base.repo.full_name !== repository ||
      pr.base.sha !== base || pr.head.sha !== candidate) throw new Error("PR head or base changed");
  if (mode === "acceptance" && env.GITHUB_SHA !== base) throw new Error("Dispatch did not use current main");
}

async function identityForEvent() {
  const payload = event();
  const comparison = env.GITHUB_EVENT_NAME === "pull_request";
  const nightly = env.GITHUB_EVENT_NAME === "schedule" ||
    (env.GITHUB_EVENT_NAME === "workflow_dispatch" && !payload.inputs?.pull_request && !payload.inputs?.candidate_sha);
  const mode = comparison ? "comparison" : nightly ? "nightly" : "acceptance";
  const pull = comparison ? payload.number : nightly ? 0 : Number(payload.inputs?.pull_request);
  const candidate = comparison ? payload.pull_request.head.sha : nightly ? env.GITHUB_SHA : payload.inputs?.candidate_sha;
  const base = comparison ? payload.pull_request.base.sha : env.GITHUB_SHA;
  if ((!nightly && (!Number.isSafeInteger(pull) || pull <= 0)) ||
      !shaPattern.test(base) || !shaPattern.test(candidate)) throw new Error("A valid PR number and full commit SHA are required");
  if (!comparison && env.GITHUB_WORKFLOW_REF !== repository + "/" + workflowPath + "@refs/heads/main") {
    throw new Error("Full acceptance requires the workflow definition from main");
  }
  if (comparison && payload.label?.name !== "ci:compare-full") throw new Error("Unrecognized comparison request");
  await current({ mode, pull, base, candidate });
  return { repository, pull, candidate, base, run, attempt, mode };
}

function fetchPrHead(pull) {
  // Supply the read token only to Git and never persist it in the checkout.
  const keys = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"];
  const previous = keys.map(key => env[key]);
  env.GIT_CONFIG_COUNT = "1";
  env.GIT_CONFIG_KEY_0 = "http." + env.GITHUB_SERVER_URL + "/.extraheader";
  env.GIT_CONFIG_VALUE_0 = "AUTHORIZATION: basic " + Buffer.from("x-access-token:" + env.GH_TOKEN).toString("base64");
  try {
    git(["fetch", "--no-tags", "origin", "refs/pull/" + pull + "/head"]);
  } finally {
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete env[key];
      else env[key] = previous[index];
    });
  }
}

const identity = await identityForEvent();
if (identity.pull) fetchPrHead(identity.pull);
if (git(["merge-base", identity.base, identity.candidate]).trim() !== identity.base) {
  throw new Error("Reconcile the exact candidate with latest main before acceptance");
}
identity.policy = policyDigest(identity.candidate);
if (identity.mode === "acceptance" && identity.policy !== policyDigest(identity.base)) {
  throw new Error("CI policy changed. Use legacy CI plus the explicitly labeled comparison path and independent review.");
}
const plan = planGit({ ...identity, full: true });
if (env.CI_PHASE === "prepare") {
  emitPlan(plan);
  appendFileSync(env.GITHUB_OUTPUT, "identity=" + JSON.stringify(identity) + "\n");
  appendFileSync(env.GITHUB_OUTPUT, "candidate=" + identity.candidate + "\n");
} else if (env.CI_PHASE === "aggregate") {
  const metadata = await get("/actions/runs/" + run);
  if (metadata.run_attempt !== attempt || metadata.event !== env.GITHUB_EVENT_NAME ||
      metadata.head_sha !== env.GITHUB_SHA || metadata.path !== workflowPath) {
    throw new Error("Workflow attempt or source no longer matches");
  }
  const jobs = [];
  for (let page = 1; ; page++) {
    const response = await get("/actions/runs/" + run + "/attempts/" + attempt + "/jobs?per_page=100&page=" + page);
    jobs.push(...response.jobs);
    if (response.jobs.length < 100) break;
  }
  const result = aggregate({ identity, expected: JSON.parse(env.CI_IDENTITY), plan: JSON.parse(env.CI_PLAN), jobs });
  await current(identity);
  const runnerSeconds = result.results.reduce((sum, job) => sum + (job.seconds ?? 0), 0);
  const started = Date.parse(metadata.run_started_at);
  const summary = [
    "## " + (identity.mode === "comparison" ? "Full comparison" : identity.mode === "nightly" ? "Nightly regression" : "Candidate acceptance"),
    "", "- Candidate " + identity.candidate, "- Base " + identity.base, "- Policy " + identity.policy,
    "- Run " + run + ", attempt " + attempt,
    "- Runner minutes before aggregation " + (runnerSeconds / 60).toFixed(2),
    "- Elapsed minutes through aggregation " + ((Date.now() - started) / 60_000).toFixed(2),
    "", "| Required job | Result | Runner seconds |", "| --- | --- | ---: |",
    ...result.results.map(job => "| [" + job.name + "](" + (job.url ?? "#") + ") | " + job.result + " | " + (job.seconds ?? "Unavailable") + " |")
  ];
  appendFileSync(env.GITHUB_STEP_SUMMARY, summary.join("\n") + "\n");
  const artifactNames = plan.shards.map(shard => "browser-results-" + shard + "-" + attempt);
  writeFileSync("acceptance-evidence.json", JSON.stringify({
    ...identity, ...result, plan, artifactNames, completedAt: new Date().toISOString(),
    url: env.GITHUB_SERVER_URL + "/" + repository + "/actions/runs/" + run,
    runnerSeconds
  }, null, 2));
  if (!result.accepted) throw new Error("One or more required jobs did not pass in this attempt");
} else {
  throw new Error("Unknown acceptance phase");
}
