import { appendFileSync, readFileSync } from "node:fs";
import { git } from "./git.mjs";
import { isPolicyPath } from "./policy-identity.mjs";
import { browserShards, fullGroups, shaPattern } from "./policy.mjs";

const security = /(?:^|\/)(?:migrations?|shared-transaction|transaction|secret-provider|secret-envelope|protected-material|execution-authority|tool-invocation-ledger|approval-policy|credential-lifecycle|durable-iam)(?:[./-]|$)/i;
const persistence = /(?:^|[/.-])(?:iam|execution|approvals?|tool-gateway|artifacts?|tasks?|triggers?|notifications?)(?:[/.-]|$)/i;
const knowledge = /(?:^|[/.-])(?:knowledge|retrieval|ingestion|embedding|ranking)(?:[/.-]|$)/i;
const queue = /(?:^|[/.-])(?:queue|sqs|execution|tasks?|triggers?|notifications?)(?:[/.-]|$)/i;
const connectors = /(?:^|[/.-])(?:aws|github|credentials?|secrets?|vault)(?:[/.-]|$)/i;
const sharedRuntimePackages = new Set([
  "domain", "contracts", "ports", "application", "transport", "agent-framework",
  "adapters-mock", "adapters-mongodb", "demo-runtime", "mock-handlers", "credential-management", "adapters-secrets-manager", "rest-core", "rest-open-api"
].map(name => "@agentcontext/" + name));

// A consumer can own suites even if the changed file belongs to one of its dependencies.
const integrationOwners = new Map(Object.entries({
  "@agentcontext/api": ["browser"],
  "@agentcontext/web": ["browser"],
  "@agentcontext/api-client": ["browser"],
  "@agentcontext/credential-worker": ["persistence", "credentials"],
  "@agentcontext/adapters-mongodb": ["persistence", "credentials"],
  "@agentcontext/adapters-openai": ["knowledge"],
  "@agentcontext/adapters-sqs": ["persistence", "queue"],
  "@agentcontext/adapters-aws-runtime": ["persistence", "queue", "credentials"]
}));
// Scope only reviewed source boundaries and the integration patterns used by the API's Vitest configs.
const scopedApiSources = new Map([
  ["apps/api/src/scripted-knowledge.ts", ["knowledge"]],
  ["apps/api/src/durable-knowledge.ts", ["persistence", "knowledge", "credentials"]]
]);
const apiIntegration = /^apps\/api\/test\/[^/]+\.(?:iam|execution|knowledge|retrieval|queue)\.integration\.ts$/;
const browserPackages = new Set(["@agentcontext/web", "@agentcontext/api-client"]);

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
    if ((!sharedRuntimePackages.has(pkg.name) && !integrationOwners.has(pkg.name)) || !/^(?:apps|packages)\/[a-z0-9-]+$/.test(pkg.directory) ||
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
      const graph = graphFor(packages);
      for (const path of changedPaths) {
        if (isPolicyPath(path)) {
          fallback ??= "Validation policy input changed: " + path;
        } else if (/^(?:docs\/.+\.(?:md|png|jpg|svg|json)|README\.md|specs\/[^/]+\.md)$/.test(path) &&
                   !path.endsWith("/AGENTS.md")) {
          continue;
        }
        const pkg = packages.find(({ directory }) => path.startsWith(directory + "/"));
        if (!pkg) {
          if (!full) fallback ??= "Shared configuration or unregistered path changed: " + path;
          continue;
        }
        direct.add(pkg.name);
        if (sharedRuntimePackages.has(pkg.name)) {
          fallback ??= "Shared runtime or security package changed: " + pkg.name;
        }
        if (security.test(path) || path.endsWith("/AGENTS.md")) {
          fallback ??= "Shared security, migration or engineering configuration changed: " + path;
        }
        if (browserPackages.has(pkg.name)) continue;

        if (pkg.name === "@agentcontext/api") {
          const groups = scopedApiSources.get(path);
          if (groups) {
            for (const group of groups) select(group, "Reviewed API boundary: " + path);
          } else if (!apiIntegration.test(path)) {
            fallback ??= "Unclassified shared runtime boundary: " + pkg.name;
          }
        }
        // Path hints supplement package ownership and never exempt unclassified API source.
        if (persistence.test(path) || connectors.test(path)) {
          select("persistence", path);
          select("credentials", path);
        }
        if (knowledge.test(path)) select("knowledge", path);
        if (queue.test(path)) {
          select("queue", path);
          select("persistence", path);
        }
      }
      affected = closeOver(direct, graph.consumers);
      dependencies = closeOver(affected, graph.dependencies).filter(name => !affected.includes(name));
      for (const name of affected) {
        for (const group of integrationOwners.get(name) ?? []) {
          select(group, (direct.has(name) ? "Changed integration owner: " : "Affected integration consumer: ") + name);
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

function manifestsAt(sha, runGit) {
  const workspace = runGit(["show", sha + ":pnpm-workspace.yaml"]);
  if (!/^packages:\s+- "apps\/\*"\s+- "packages\/\*"\s*$/.test(workspace)) {
    throw new Error("Unrecognized pnpm workspace configuration");
  }
  const files = runGit(["ls-tree", "-r", "-z", "--name-only", sha, "--", "apps", "packages"]).split("\0");
  return files.filter(path => /^(apps|packages)\/[^/]+\/package\.json$/.test(path)).map(path => {
    const manifest = JSON.parse(runGit(["show", sha + ":" + path]));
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
    return planImpact({ base, candidate, full, paths, packages: manifestsAt(candidate, runGit) });
  } catch {
    return planImpact({ base, candidate, full, error: "Git comparison or workspace graph unavailable" });
  }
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
