import { readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";

async function removeIfPresent(path: string): Promise<void> {
  try { await unlink(path); }
  catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

export default async function teardown(): Promise<void> {
  const path = process.env.AGENTCONTEXT_E2E_BOOTSTRAP_PATH;
  const token = process.env.AGENTCONTEXT_E2E_SHUTDOWN_TOKEN;
  if (!path || !token || resolve(dirname(path)) !== resolve(tmpdir()) ||
      !/^agentcontext-e2e-[0-9a-f-]{36}\.json$/i.test(basename(path))) {
    throw new Error("Invalid isolated E2E identity path");
  }
  try {
    const response = await fetch(`http://127.0.0.1:${Number(process.env.AGENTCONTEXT_E2E_API_PORT ?? 3001)}/__e2e/shutdown`, {
      method: "POST", headers: { "x-e2e-shutdown-token": token }, signal: AbortSignal.timeout(2000)
    });
    if (response.status !== 204) console.warn(`E2E shutdown returned ${response.status}`);
  } catch (error) {
    console.warn("E2E server shutdown request failed", error);
  }
  for (let attempt = 0; attempt < 50; attempt += 1) {
    let owner: string;
    try { owner = await readFile(`${path}.owned`, "utf8"); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
      throw error;
    }
    if (owner !== token) throw new Error("E2E identity ownership marker does not match");
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  await removeIfPresent(`${path}.lock`);
  await removeIfPresent(path);
  await removeIfPresent(`${path}.owned`);
}
