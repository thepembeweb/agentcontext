import { unlink, writeFile } from "node:fs/promises";
import { createBootstrap } from "../src/bootstrap";
import { buildServer } from "../src/server";
import { ScryptPasswordHasher } from "../src/security";

const path = process.env.AGENTCONTEXT_BOOTSTRAP_PATH;
const shutdownToken = process.env.AGENTCONTEXT_E2E_SHUTDOWN_TOKEN;
if (!path || !shutdownToken) throw new Error("An isolated E2E bootstrap path and shutdown token are required");
await createBootstrap({
  path, email: "olivia@example.test", displayName: "Olivia", password: "Synthetic-demo-password-2026!",
  clock: { now: () => new Date() }, hasher: new ScryptPasswordHasher()
});
try { await writeFile(`${path}.owned`, shutdownToken, { encoding: "utf8", flag: "wx", mode: 0o600 }); }
catch (error) { await unlink(path); throw error; }
// Exercise a lost provider reply through the existing native fault seam in this isolated test server.
let loseNextReply = false, awaitingTerminal = false;
const app = buildServer(undefined, { identityPath: path, trustedWebPort: Number(process.env.AGENTCONTEXT_E2E_WEB_PORT ?? 5173),
  beforeTraceAppend(detail) {
    if (detail.kind === "execution" && detail.state === "failed" && detail.failure === "TOOL_OUTCOME_UNKNOWN") awaitingTerminal = false;
  }, jiraFaults: {
  async afterMutation(effect) {
    if (!loseNextReply) return effect;
    loseNextReply = false;
    awaitingTerminal = true;
    throw new Error("Synthetic Jira reply lost");
  },
  lookupUnavailable() {
    return awaitingTerminal;
  }
} });
app.post("/__e2e/jira-reply/:mode", async (request, reply) => {
  if (request.headers["x-e2e-shutdown-token"] !== shutdownToken) return reply.code(403).send();
  const { mode } = request.params as { mode: string };
  if (mode !== "lose-next" && mode !== "restore") return reply.code(400).send();
  loseNextReply = mode === "lose-next";
  awaitingTerminal = false;
  return reply.code(204).send();
});
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  try { await app.close(); await unlink(path); await unlink(`${path}.owned`); }
  catch (error) { console.error("Could not clean up the E2E server", error); process.exitCode = 1; }
}
app.post("/__e2e/shutdown", async (request, reply) => {
  if (request.headers["x-e2e-shutdown-token"] !== shutdownToken) return reply.code(403).send();
  setImmediate(() => { void shutdown(); });
  return reply.code(204).send();
});
try {
  await app.listen({ host: "127.0.0.1", port: Number(process.env.AGENTCONTEXT_E2E_API_PORT ?? 3001) });
} catch (error) {
  await unlink(path);
  await unlink(`${path}.owned`);
  throw error;
}
process.on("SIGINT", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });
