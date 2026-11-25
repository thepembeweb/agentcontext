import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const workspacePaths = ["apps", "packages"];
const allowedDependencies = {
  "@agentcontext/api": [
    "@agentcontext/adapters-mock",
    "@agentcontext/agent-framework",
    "@agentcontext/application",
    "@agentcontext/contracts",
    "@agentcontext/domain",
    "@agentcontext/ports",
    "@agentcontext/transport"
  ],
  "@agentcontext/web": [
    "@agentcontext/api-client",
    "@agentcontext/contracts",
    "@agentcontext/mock-handlers"
  ],
  "@agentcontext/adapters-mock": [
    "@agentcontext/domain",
    "@agentcontext/ports"
  ],
  "@agentcontext/agent-framework": [],
  "@agentcontext/api-client": ["@agentcontext/contracts"],
  "@agentcontext/application": [
    "@agentcontext/domain",
    "@agentcontext/ports"
  ],
  "@agentcontext/contracts": ["@agentcontext/domain"],
  "@agentcontext/domain": [],
  "@agentcontext/mock-handlers": [
    "@agentcontext/adapters-mock",
    "@agentcontext/application",
    "@agentcontext/contracts",
    "@agentcontext/domain",
    "@agentcontext/ports",
    "@agentcontext/transport"
  ],
  "@agentcontext/ports": ["@agentcontext/domain"],
  "@agentcontext/transport": [
    "@agentcontext/application",
    "@agentcontext/contracts",
    "@agentcontext/domain",
    "@agentcontext/ports"
  ]
};
const allowedDevDependencies = {
  "@agentcontext/api": ["@agentcontext/mock-handlers"],
  "@agentcontext/application": ["@agentcontext/adapters-mock"]
};
const errors = [];
const workspacePackages = new Map();

for (const workspacePath of workspacePaths) {
  const directory = path.join(root, workspacePath);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const packagePath = path.join(directory, entry.name, "package.json");
    try {
      const manifest = JSON.parse(await readFile(packagePath, "utf8"));
      if (manifest.name?.startsWith("@agentcontext/")) {
        workspacePackages.set(manifest.name, {
          directory: path.dirname(packagePath),
          manifest
        });
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

for (const [name, { manifest }] of workspacePackages) {
  const allowed = allowedDependencies[name];
  if (!allowed) {
    errors.push(`${name} is missing from the dependency boundary allowlist.`);
    continue;
  }
  const dependencies = {
    ...manifest.dependencies,
    ...manifest.peerDependencies,
    ...manifest.optionalDependencies
  };
  for (const dependency of Object.keys(dependencies)) {
    if (
      dependency.startsWith("@agentcontext/") &&
      (!workspacePackages.has(dependency) || !allowed.includes(dependency))
    ) {
      errors.push(`${name} may not depend on ${dependency}.`);
    }
    for (const dependency of Object.keys(manifest.devDependencies ?? {})) {
      if (dependency.startsWith("@agentcontext/") &&
          (!workspacePackages.has(dependency) ||
            (!allowed.includes(dependency) && !(allowedDevDependencies[name] ?? []).includes(dependency)))) {
        errors.push(`${name} may not have a development dependency on ${dependency}.`);
      }
    }
  }
}

const nodeBuiltins = new Set(builtinModules.map((name) => name.replace(/^node:/, "")));
const visitedBrowserPackages = new Set();
const browserPackages = [];

function visitBrowserPackage(name) {
  if (visitedBrowserPackages.has(name)) return;
  visitedBrowserPackages.add(name);
  const workspacePackage = workspacePackages.get(name);
  if (!workspacePackage) return;
  browserPackages.push(workspacePackage);
  for (const dependency of Object.keys(workspacePackage.manifest.dependencies ?? {})) {
    if (!dependency.startsWith("@agentcontext/")) continue;
    visitBrowserPackage(dependency);
  }
}

visitBrowserPackage("@agentcontext/web");

async function sourceFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await sourceFiles(entryPath)));
    } else if (/\.(?:ts|tsx|js|jsx|mjs)$/.test(entry.name)) {
      files.push(entryPath);
    }
  }
  return files;
}

const importPattern =
  /\b(?:import|export)\s+(?:[\s\S]*?\s+from\s*)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;

for (const { directory, manifest } of workspacePackages.values()) {
  const sourceDirectory = path.join(directory, "src");
  let files;
  try {
    files = await sourceFiles(sourceDirectory);
  } catch (error) {
    if (error.code === "ENOENT") continue;
    throw error;
  }

  for (const file of files) {
    const testFile = /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
    const source = await readFile(file, "utf8");
    for (const match of source.matchAll(importPattern)) {
      const specifier = match[1] ?? match[2];
      const internalPackage = specifier.match(/^(@agentcontext\/[^/]+)/)?.[1];
      if (specifier.startsWith(".")) {
        const target = path.resolve(path.dirname(file), specifier);
        const relative = path.relative(directory, target);
        if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          errors.push(`${path.relative(root, file)} imports outside its package: "${specifier}".`);
        }
      }
      if (
        internalPackage &&
        !(manifest.dependencies ?? {})[internalPackage] &&
        !(testFile && (manifest.devDependencies ?? {})[internalPackage]) &&
        !(manifest.peerDependencies ?? {})[internalPackage]
      ) {
        errors.push(
          `${path.relative(root, file)} imports undeclared workspace dependency ${internalPackage}.`
        );
      }

      const moduleName = specifier.replace(/^node:/, "");
      if (
        visitedBrowserPackages.has(manifest.name) && !testFile &&
        (specifier.startsWith("node:") ||
        nodeBuiltins.has(moduleName) ||
        moduleName === "fastify" ||
        moduleName.startsWith("@langchain/"))
      ) {
        errors.push(
          `${path.relative(root, file)} imports server-only module "${specifier}" in the browser dependency graph.`
        );
      }
    }
  }
}

if (errors.length > 0) {
  console.error(errors.map((error) => `- ${error}`).join("\n"));
  process.exitCode = 1;
} else {
  console.log(
    `Dependency boundaries passed for ${workspacePackages.size} workspace packages and ${browserPackages.length} browser-reachable packages.`
  );
}
