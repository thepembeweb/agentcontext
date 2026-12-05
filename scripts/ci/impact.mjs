import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { browserShards, fullGroups, policyPaths, shaPattern } from "./policy.mjs";

const security = /(?:^|\/)(?:migrations?|shared-transaction|transaction|secret-provider|secret-envelope|protected-material|execution-authority|tool-invocation-ledger|approval-policy|credential-lifecycle|durable-iam)(?:[./-]|$)/i;
const persistence = /(?:^|[/.-])(?:iam|execution|approvals?|tool-gateway|artifacts?|tasks?|triggers?|notifications?)(?:[/.-]|$)/i;
const knowledge = /(?:^|[/.-])(?:knowledge|retrieval|ingestion|embedding|ranking)(?:[/.-]|$)/i;
const queue = /(?:^|[/.-])(?:queue|sqs|tasks?|triggers?|notifications?)(?:[/.-]|$)/i;
const connectors = /(?:^|[/.-])(?:aws|github|credentials?|secrets?|vault)(?:[/.-]|$)/i;
const knownPackages = new Set([
  "api", "web", "credential-worker", "api-client", "agent-framework", "adapters-aws-runtime",
  "adapters-mock", "adapters-mongodb", "adapters-openai", "adapters-secrets-manager", "adapters-sqs",
  "application", "contracts", "credential-management", "demo-runtime", "domain", "mock-handlers",
  "ports", "transport"
].map(name => "@agentcontext/" + name));

export function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

function closeOver(start, edges) {
  const visited = new Set(start);
  for (const name of visited) {
    for (const other of edges.get(name) ?? []) visited.add(other);
  }
  return [...visited].sort();
}

function graphFor(packages) {
  const dependencies = new Map();
  const consumers = new Map();
  const names = new Set(packages.map(pkg => pkg.name));
  if (!packages.length || names.size !== packages.length ||
      new Set(packages.map(pkg => pkg.directory)).size !== packages.length) throw new Error("Invalid workspace graph");
  for (const pkg of packages) {
    if (!knownPackages.has(pkg.name) || !/^(?:apps|packages)\/[a-z0-9-]+$/.test(pkg.directory) ||
        !Array.isArray(pkg.dependencies) || pkg.dependencies.some(name => !names.has(name))) {
      throw new Error("Unknown workspace package or dependency");
    }
    dependencies.set(pkg.name, pkg.dependencies);
    for (const name of pkg.dependencies) {
      if (!consumers.has(name)) consumers.set(name, []);
      consumers.get(name).push(pkg.name);
    }
  }
  return { dependencies, consumers };
}

export function planImpact({ base, candidate, paths = [], packages = [], full = false, error }) {
  const validPaths = Array.isArray(paths) && paths.every(path => typeof path === "string" && path.length > 0);
  const changedPaths = validPaths ? [...new Set(paths)].sort() : [];
  const direct = new Set();
  const reasons = { offline: ["Required shared validation"] };
  let affected = [];
  let dependencies = [];
  let fallback = error;
  const select = (group, why) => (reasons[group] ??= []).push(why);

  try {
    if (!shaPattern.test(base) || !shaPattern.test(candidate) || !validPaths) throw new Error("Invalid comparison input");
    if (!fallback) {
      const graph = full ? null : graphFor(packages);
      for (const path of changedPaths) {
        if (/^(?:docs\/.+\.(?:md|png|jpg|svg|json)|README\.md|specs\/[^/]+\.md)$/.test(path) && !path.endsWith("/AGENTS.md")) continue;
        if (security.test(path) || /^packages\/(?:credential-management|adapters-secrets-manager)\//.test(path)) {
          fallback ??= "Shared security or migrations changed";
        }
        const pkg = packages.find(({ directory }) => path.startsWith(directory + "/"));
        if (!pkg || /\/(?:package\.json|tsconfig[^/]*\.json|AGENTS\.md)$/.test(path)) {
          if (!full) fallback ??= "Shared configuration or unregistered path changed";
          continue;
        }
        direct.add(pkg.name);
        const name = pkg.name.slice("@agentcontext/".length);
        if (name === "adapters-mongodb" || persistence.test(path) || connectors.test(path)) select("persistence", path);
        if (knowledge.test(path) || name === "adapters-openai") select("knowledge", path);
        if (queue.test(path)) { select("queue", path); select("persistence", path); }
        if (connectors.test(path) || ["credential-worker", "adapters-mongodb"].includes(name) || persistence.test(path)) select("credentials", path);
        if (["api", "application", "transport", "ports", "agent-framework", "adapters-mongodb"].includes(name) &&
            ![persistence, knowledge, queue, connectors].some(rule => rule.test(path))) {
          fallback ??= "Unclassified shared runtime boundary";
        }
      }
      if (graph) {
        affected = closeOver(direct, graph.consumers);
        dependencies = closeOver(affected, graph.dependencies).filter(name => !affected.includes(name));
        if (affected.includes("@agentcontext/contracts")) {
          for (const group of fullGroups) select(group, "Shared contracts and their consumers");
        }
        if (affected.some(name => ["@agentcontext/web", "@agentcontext/api"].includes(name))) {
          select("browser", "Browser runtime consumer affected");
        }
      }
    }
  } catch (failure) {
    fallback = failure.message;
  }

  if (full || fallback) {
    for (const group of fullGroups) select(group, fallback ?? "Explicit full validation");
  }
  const groups = fullGroups.filter(group => group in reasons);
  return {
    candidate, base, changedPaths, direct: [...direct].sort(), affected, dependencies,
    groups, shards: groups.includes("browser") ? browserShards : [], reasons,
    tier: full || fallback || groups.length === fullGroups.length ? 3 : groups.length > 1 ? 2 : 1,
    fallback: fallback ?? null
  };
}

function manifestsAt(sha) {
  const workspace = git(["show", sha + ":pnpm-workspace.yaml"]);
  if (!/^packages:\s+- "apps\/\*"\s+- "packages\/\*"\s*$/.test(workspace)) {
    throw new Error("Unrecognized pnpm workspace configuration");
  }
  const files = git(["ls-tree", "-r", "-z", "--name-only", sha, "--", "apps", "packages"]).split("\0");
  return files.filter(path => /^(apps|packages)\/[^/]+\/package\.json$/.test(path)).map(path => {
    const manifest = JSON.parse(git(["show", sha + ":" + path]));
    const dependencies = Object.assign({}, manifest.dependencies, manifest.devDependencies,
      manifest.peerDependencies, manifest.optionalDependencies);
    return {
      directory: path.slice(0, -"/package.json".length),
      name: manifest.name,
      dependencies: Object.keys(dependencies).filter(name =>
        name.startsWith("@agentcontext/") || String(dependencies[name]).startsWith("workspace:"))
    };
  });
}

export function planGit({ base, candidate, full = false, runGit = git }) {
  try {
    if (!shaPattern.test(base) || !shaPattern.test(candidate)) throw new Error("Invalid commit SHA");
    if (runGit(["merge-base", base, candidate]).trim() !== base) throw new Error("Candidate has not reconciled the accepted base");
    // Treat adds and deletes independently, including both sides of a rename.
    const paths = runGit(["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", base, candidate, "--"]).split("\0").filter(Boolean);
    return planImpact({ base, candidate, full, paths, packages: manifestsAt(candidate) });
  } catch {
    return planImpact({ base, candidate, full, error: "Git comparison or workspace graph unavailable" });
  }
}

export function policyDigest(sha) {
  if (!shaPattern.test(sha)) throw new Error("Invalid policy commit");
  const tree = git(["ls-tree", "-r", "-z", sha, "--", ...policyPaths]);
  if (!tree) throw new Error("Missing CI policy");
  return createHash("sha256").update(tree).digest("hex");
}

export function event() {
  return JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
}

export function emitPlan(plan) {
  const json = JSON.stringify(plan);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "plan=" + json + "\n");
  if (process.env.GITHUB_STEP_SUMMARY) {
    const escaped = JSON.stringify(plan, null, 2).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, "## Validation plan\n\n<pre>" + escaped + "</pre>\n");
  }
  console.log(json);
}
