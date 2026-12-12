import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import { dependencyErrors, importsProtectedOnboardingWorkload, sourceImports } from "./boundary-helpers.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const workspacePaths = ["apps", "packages"];
const allowedDependencies = {
  "@agentcontext/adapters-aws-runtime": ["@agentcontext/contracts", "@agentcontext/domain", "@agentcontext/ports"],
  "@agentcontext/credential-worker": ["@agentcontext/contracts", "@agentcontext/adapters-mongodb", "@agentcontext/adapters-secrets-manager", "@agentcontext/application", "@agentcontext/credential-management", "@agentcontext/domain", "@agentcontext/ports"],
  "@agentcontext/credential-management": ["@agentcontext/contracts", "@agentcontext/domain", "@agentcontext/ports"],
  "@agentcontext/adapters-secrets-manager": ["@agentcontext/credential-management"],
  "@agentcontext/adapters-sqs": ["@agentcontext/contracts", "@agentcontext/ports"],
  "@agentcontext/adapters-mongodb": ["@agentcontext/credential-management", "@agentcontext/contracts", "@agentcontext/domain", "@agentcontext/ports"],
  "@agentcontext/api": [
    "@agentcontext/adapters-aws-runtime",
    "@agentcontext/adapters-mongodb",
    "@agentcontext/adapters-openai",
    "@agentcontext/adapters-sqs",
    "@agentcontext/adapters-mock",
    "@agentcontext/agent-framework",
    "@agentcontext/application",
    "@agentcontext/contracts",
    "@agentcontext/credential-worker",
    "@agentcontext/demo-runtime",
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
  "@agentcontext/adapters-openai": ["@agentcontext/application", "@agentcontext/contracts", "@agentcontext/domain", "@agentcontext/ports"],
  "@agentcontext/agent-framework": ["@agentcontext/contracts", "@agentcontext/domain", "@agentcontext/ports"],
  "@agentcontext/api-client": ["@agentcontext/contracts", "@agentcontext/rest-core"],
  "@agentcontext/application": [
    "@agentcontext/domain",
    "@agentcontext/ports"
  ],
  "@agentcontext/contracts": ["@agentcontext/domain", "@agentcontext/rest-core", "@agentcontext/rest-open-api"],
  "@agentcontext/rest-core": [],
  "@agentcontext/rest-open-api": ["@agentcontext/rest-core"],
  "@agentcontext/demo-runtime": [
    "@agentcontext/adapters-mock",
    "@agentcontext/application",
    "@agentcontext/contracts",
    "@agentcontext/domain",
    "@agentcontext/ports"
  ],
  "@agentcontext/domain": [],
  "@agentcontext/mock-handlers": [
    "@agentcontext/adapters-mock",
    "@agentcontext/application",
    "@agentcontext/contracts",
    "@agentcontext/domain",
    "@agentcontext/demo-runtime",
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
  "@agentcontext/adapters-openai": ["@agentcontext/demo-runtime"],
  "@agentcontext/adapters-mongodb": ["@agentcontext/adapters-mock"],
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
  errors.push(...dependencyErrors(name, manifest, workspacePackages, allowed, allowedDevDependencies[name] ?? []));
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
  const dependencies = {
    ...workspacePackage.manifest.dependencies,
    ...workspacePackage.manifest.peerDependencies,
    ...workspacePackage.manifest.optionalDependencies
  };
  for (const dependency of Object.keys(dependencies)) {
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
    } else if (/\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/.test(entry.name)) {
      files.push(entryPath);
    }
  }
  return files;
}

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
    for (const specifier of sourceImports(file, source)) {
      if (specifier === null) {
        if (!testFile && (visitedBrowserPackages.has(manifest.name) ||
            manifest.name === "@agentcontext/domain" || manifest.name === "@agentcontext/application")) {
          errors.push(`${path.relative(root, file)} has a non-literal module import that cannot be checked.`);
        }
        continue;
      }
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
        !(manifest.peerDependencies ?? {})[internalPackage] &&
        !(manifest.optionalDependencies ?? {})[internalPackage]
      ) {
        errors.push(
          `${path.relative(root, file)} imports undeclared workspace dependency ${internalPackage}.`
        );
      }

      if (specifier === "@agentcontext/credential-worker/aws-controlled-worker" &&
          path.relative(root,file).replaceAll("\\","/") !== "apps/api/src/aws-controlled-worker.ts") {
        errors.push(`${path.relative(root,file)} imports the controlled AWS composition outside its protected entry point.`);
      }
      if (specifier === "@agentcontext/credential-worker/github-acceptance-entry" &&
          path.relative(root,file).replaceAll("\\","/") !== "apps/api/src/github-acceptance-worker.ts") {
        errors.push(`${path.relative(root,file)} imports the controlled GitHub composition outside its protected entry point.`);
      }
      if (specifier === "@agentcontext/credential-worker/aws-credentials" && manifest.name !== "@agentcontext/credential-worker") {
        errors.push(`${path.relative(root,file)} imports runtime AWS credentials outside the protected worker.`);
      }
      if (importsProtectedOnboardingWorkload(manifest.name,specifier)) {
        errors.push(`${path.relative(root, file)} imports a protected connector onboarding workload outside the credential worker.`);
      }
      if (specifier === "@aws-sdk/client-secrets-manager" && manifest.name !== "@agentcontext/adapters-secrets-manager") {
        errors.push(`${path.relative(root, file)} imports the connector secret SDK outside its isolated adapter.`);
      }
      if (["@aws-sdk/client-sts", "@aws-sdk/client-lambda", "@aws-sdk/client-cloudwatch", "@aws-sdk/client-cloudwatch-logs"].includes(specifier) &&
          manifest.name !== "@agentcontext/credential-worker") {
        errors.push(`${path.relative(root,file)} imports an onboarding SDK outside the protected worker.`);
      }
      const moduleName = specifier.replace(/^node:/, "");
      if (!testFile &&
          (manifest.name === "@agentcontext/domain" || manifest.name === "@agentcontext/application") &&
          !specifier.startsWith(".") && !internalPackage) {
        errors.push(`${path.relative(root, file)} imports external module "${specifier}" in a protected layer.`);
      }
      if (
        visitedBrowserPackages.has(manifest.name) && !testFile &&
        (specifier.startsWith("node:") ||
        nodeBuiltins.has(moduleName) ||
        /^(?:openai|mongodb|@agentcontext\/adapters-(?:openai|mongodb))(?:\/|$)/u.test(moduleName) ||
        moduleName.startsWith("@aws-sdk/") || moduleName.startsWith("@agentcontext/credential-management") ||
        moduleName.startsWith("@agentcontext/adapters-secrets-manager") || moduleName === "@agentcontext/adapters-aws-runtime" || moduleName === "fastify" ||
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
