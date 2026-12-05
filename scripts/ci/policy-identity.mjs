import { createHash } from "node:crypto";
import { git } from "./git.mjs";
import { shaPattern, workflowPath } from "./policy.mjs";

export const policyVersion = 2;

const requiredInputs = [
  ".github/actions/setup-ci/action.yml",
  ".github/workflows/ci.yml",
  ".github/workflows/ci-development.yml",
  ".github/workflows/ci-suites.yml",
  workflowPath,
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "scripts/ci/policy.mjs",
  "turbo.json"
];
const acceptedEntrypoints = new Set([
  "apps/credential-worker/src/aws-verification-acceptance.ts",
  "packages/adapters-mongodb/src/operator.ts"
]);
const policyDirectories = /^(?:\.github\/(?:actions|workflows)|scripts|infra|docker)\//;
const toolingFile = /^(?:package\.json|pnpm-(?:lock|workspace)\.yaml|turbo\.json|tsconfig(?:\.[^.]+)*\.json|\.npmrc|\.?pnpmfile\.[cm]?js|\.gitattributes|\.gitignore|\.nvmrc|\.node-version|\.tool-versions|\.gitmodules|\.env(?:\..+)?|\.eslintrc(?:\..+)?|\.eslintignore)$/;
const testConfiguration = /^(?:vitest|playwright|jest|cypress|vite|eslint)\..+$|(?:^|\.)config\.(?:[cm]?[jt]sx?|json|ya?ml)$/;
const composeFile = /^(?:docker-compose|compose)(?:[.-].+)?\.ya?ml$|^(?:[^.]+\.)?Dockerfile(?:\..+)?$/i;
const workspacePolicyDirectory = /^(?:apps|packages)\/[^/]+\/(?:scripts|infra|validation|ci)\//;
const testSupportDirectory = /^(?:apps|packages)\/[^/]+\/(?:test|tests|e2e|__tests__)\//;
const ordinarySuite = /\.(?:test|spec|integration)\.[cm]?[jt]sx?$/;
const testEntrypoint = /^(?:e2e|test|vitest|playwright|global)-(?:setup|teardown|ports|config|server|environment)(?:\.|-)/;

export function isPolicyPath(path) {
  const filename = path.slice(path.lastIndexOf("/") + 1);
  return policyDirectories.test(path) || toolingFile.test(filename) || testConfiguration.test(filename) ||
    composeFile.test(filename) || workspacePolicyDirectory.test(path) || acceptedEntrypoints.has(path) ||
    testEntrypoint.test(filename) || (testSupportDirectory.test(path) && !ordinarySuite.test(filename));
}

export function policyDigest(sha, runGit = git) {
  if (!shaPattern.test(sha) || runGit(["cat-file", "-t", sha]).trim() !== "commit") {
    throw new Error("Invalid validation policy commit");
  }
  const entries = new Map();
  for (const record of runGit(["ls-tree", "--full-tree", "-r", "-z", sha]).split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) throw new Error("Malformed Git policy tree entry");
    const path = record.slice(tab + 1);
    if (!isPolicyPath(path)) continue;
    const object = record.slice(0, tab);
    if (entries.has(path) || !/^100(?:644|755) blob [a-f0-9]{40}$/.test(object)) {
      throw new Error("Validation policy input must be a regular Git blob: " + path);
    }
    entries.set(path, object);
  }
  for (const path of requiredInputs) {
    if (!entries.has(path)) throw new Error("Missing required validation policy input: " + path);
  }
  for (const [path, field] of [["package.json", "scripts"], ["turbo.json", "tasks"]]) {
    const value = JSON.parse(runGit(["show", sha + ":" + path]))?.[field];
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length) {
      throw new Error("Invalid required validation policy metadata: " + path);
    }
  }
  // Sort independently of Git's tree traversal. Include paths, modes and blob identities.
  const ordered = [...entries.keys()].sort().map(path => [path, entries.get(path)]);
  return createHash("sha256").update(JSON.stringify([policyVersion, ordered])).digest("hex");
}

export function acceptancePolicy({ mode, candidate, base }, runGit = git) {
  if (!["acceptance", "comparison", "nightly"].includes(mode)) throw new Error("Invalid validation mode");
  const policy = policyDigest(candidate, runGit);
  if (mode === "acceptance" && policy !== policyDigest(base, runGit)) {
    throw new Error("CI policy changed. Use legacy CI plus the explicitly labeled comparison path and independent review.");
  }
  return { policy, policyVersion };
}
