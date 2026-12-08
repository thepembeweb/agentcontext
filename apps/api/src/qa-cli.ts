import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { QaProfileId } from "@agentcontext/contracts";
import { demoPassword, qaProfile, type QaRuntimeMode } from "@agentcontext/demo-runtime";
import { createQaNamespace } from "./qa-namespace";
import { QaConfigurationError, qaPorts, validateQaEnvironment } from "./qa-environment";
import { validateQaFixtures } from "./qa-validation";
import { projectQaCatalogue } from "./qa-catalogue";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const commands = {
  seed: "pnpm qa:seed [--profile full] [--dry-run]",
  inspect: "pnpm qa:inspect [--json]",
  reset: "pnpm qa:reset [--profile full] [--yes]",
  validate: "pnpm qa:validate",
  dev: "pnpm qa:dev:mock | pnpm qa:dev:simulated"
};

async function start(mode: QaRuntimeMode, env: NodeJS.ProcessEnv) {
  validateQaEnvironment(env, mode);
  const ports = qaPorts(env);
  const webRoot = join(root, "apps", "web");
  const catalogueModule = join(webRoot, "src", "qa-devui", "catalogue-data.ts").replaceAll("\\", "/");
  const webRequire = createRequire(join(webRoot, "package.json"));
  const vite = await import(pathToFileURL(webRequire.resolve("vite")).href) as {
    createServer: (options: {
      root: string; mode: QaRuntimeMode; plugins: { name: string; load?(id: string): Promise<string | undefined> }[]; define: Record<string, string>;
      server: { host: string; port: number; strictPort: boolean; proxy?: Record<string, string> };
    }) => Promise<{ listen(): Promise<unknown>; close(): Promise<void> }>;
  };
  const mock = mode === "mock" ? await createQaNamespace().openRuntime(env, "mock") : undefined;
  let api: Awaited<ReturnType<typeof import("./server").startSimulatedServer>> | undefined;
  let web: Awaited<ReturnType<typeof vite.createServer>> | undefined;
  let stop!: () => void;
  const stopped = new Promise<void>(resolveStop => { stop = resolveStop; });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    if (mode === "simulated") api = await (await import("./server")).startSimulatedServer(env);
    web = await vite.createServer({
      root: webRoot, mode,
      plugins: [{
        name: "agentcontext-qa-validated-startup",
        async load(id) {
          if (id === catalogueModule) {
            return "export default " + JSON.stringify(await projectQaCatalogue(root));
          }
        }
      }],
      define: {
        "import.meta.env.VITE_QA_PROFILE": JSON.stringify(mock?.profileId ?? null),
        "import.meta.env.VITE_QA_DEVUI": "true",
        "import.meta.env.VITE_QA_FIXTURE_PASSWORD": JSON.stringify(demoPassword)
      },
      server: { host: "127.0.0.1", port: ports.web, strictPort: true,
        ...(mode === "simulated" && { proxy: { "/api": "http://127.0.0.1:" + ports.api } }) }
    });
    await web.listen();
    console.log("AgentContext QA " + mode + " ready at http://127.0.0.1:" + ports.web);
    await stopped;
  } catch (error) {
    if (error instanceof QaConfigurationError) throw error;
    throw new QaConfigurationError("QA startup failed. Check profile preparation and configured ports");
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    try { await web?.close(); }
    finally {
      if (api) await api.close();
      if (mock) await mock.release();
    }
  }
}

async function main(args: string[]) {
  const command = args.shift();
  const runtime = command === "dev" ? args.shift() : undefined;
  const allowed = {
    profile: command === "seed" || command === "reset",
    "dry-run": command === "seed",
    json: command === "inspect",
    yes: command === "reset"
  };
  const { values } = parseArgs({ args, options: {
    ...(allowed.profile && { profile: { type: "string" } }),
    ...(allowed["dry-run"] && { "dry-run": { type: "boolean" } }),
    ...(allowed.json && { json: { type: "boolean" } }),
    ...(allowed.yes && { yes: { type: "boolean" } }),
    help: { type: "boolean", short: "h" }
  } });
  if (values.help) {
    console.log(command && Object.hasOwn(commands, command) ? commands[command as keyof typeof commands] : Object.values(commands).join("\n"));
    return;
  }
  if (command === "validate") {
    console.log(JSON.stringify(await validateQaFixtures(root), null, 2));
    return;
  }

  process.env.AGENTCONTEXT_QA_MODE ??= "true";
  const env = process.env;
  const namespace = createQaNamespace();
  if (command === "dev" && (runtime === "mock" || runtime === "simulated")) {
    await start(runtime, env);
    return;
  }
  if (command === "inspect") {
    console.log(JSON.stringify(await namespace.inspect(env), null, values.json ? undefined : 2));
    return;
  }
  if (command !== "seed" && command !== "reset") throw new QaConfigurationError("Unknown QA command. Use --help");
  const selected = QaProfileId.safeParse(values.profile ?? env.AGENTCONTEXT_QA_PROFILE ?? "full");
  if (!selected.success) throw new QaConfigurationError("Unknown QA profile. Run pnpm qa:validate for supported profiles");
  const profile = qaProfile(selected.data);
  if (command === "seed") {
    const status = await namespace.seed(env, profile.id, values["dry-run"] === true);
    console.log(JSON.stringify({ status, profile }, null, 2));
    return;
  }

  let confirmed = values.yes === true;
  if (!confirmed && process.stdin.isTTY) {
    const inspection = await namespace.inspect(env);
    if (inspection.initialization !== "configured") throw new QaConfigurationError("QA reset requires an existing marked namespace");
    const input = createInterface({ input: process.stdin, output: process.stdout });
    try {
      confirmed = await input.question(
        "Replace operational fixtures in " + inspection.namespace + " with profile " + profile.id +
        "? QA identity and organisation policy are preserved. Type reset to continue: "
      ) === "reset";
    } finally { input.close(); }
  }
  await namespace.reset(env, profile.id, confirmed);
  console.log("QA profile configured as " + profile.id + ". Start its runtime to prepare fresh operational fixtures.");
}

void main(process.argv.slice(2)).catch((error: unknown) => {
  const usageFailure = error instanceof TypeError && "code" in error && typeof error.code === "string" &&
    error.code.startsWith("ERR_PARSE_ARGS_");
  console.error(error instanceof QaConfigurationError || usageFailure ? error.message :
    process.argv[2] === "validate" && error instanceof Error ? error.message :
      "QA command failed. Check platform permissions, port availability and the isolated namespace.");
  process.exitCode = 1;
});
