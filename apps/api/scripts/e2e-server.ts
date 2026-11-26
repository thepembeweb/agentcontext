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
const app = buildServer(undefined, { identityPath: path });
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
  await app.listen({ host: "127.0.0.1", port: 3001 });
} catch (error) {
  await unlink(path);
  await unlink(`${path}.owned`);
  throw error;
}
process.on("SIGINT", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });
