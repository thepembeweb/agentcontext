import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const plan = JSON.parse(process.env.CI_PLAN);
const full = plan.tier === 3;
const packages = [...new Set(plan.affected)];
if (!packages.every(name => /^@agentcontext\/[a-z0-9-]+$/.test(name))) throw new Error("Invalid Turbo filter");
const filters = full ? [] : packages.map(name => "--filter=" + name);
const turboFlags = ["--concurrency=2", "--cache=local:rw", ...filters];
const runWorkspaceChecks = full || filters.length > 0;
// Keep unit tests separate from TypeScript workers to preserve the accepted execution load.
const checks = [
  ...(runWorkspaceChecks ? [["exec", "turbo", "run", "lint", ...turboFlags]] : []),
  ["exec", "eslint", ".", "--max-warnings=0"],
  ...(runWorkspaceChecks ? [
    ["exec", "turbo", "run", "typecheck", ...turboFlags],
    ["exec", "turbo", "run", "test", ...turboFlags]
  ] : []),
  ["check:boundaries"],
  ...(full || packages.includes("@agentcontext/contracts") ? [["check:openapi"]] : []),
  ...(full || plan.groups.includes("credentials") ? [["test:aws:verify"], ["test:aws:credentials"]] : []),
  ...(full ? [["test:aws:verify:live", "plan"], ["build", "--concurrency=2", "--cache=local:rw"],
    ["test:integration:tasks:live", "plan"]] : [])
];
let failed = false;
for (const args of checks) {
  const start = Date.now();
  const result = spawnSync(process.platform === "win32" ? "pnpm.cmd" : "pnpm", args, {
    stdio: "inherit", shell: process.platform === "win32"
  });
  const passed = result.status === 0;
  failed ||= !passed;
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      "- " + (passed ? "Passed" : "Failed") + " **pnpm " + args.join(" ") + "** (" + Math.round((Date.now() - start) / 1000) + " s)\n");
  }
}
process.exitCode = failed ? 1 : 0;
