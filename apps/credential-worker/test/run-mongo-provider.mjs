import { randomBytes } from "node:crypto";
import { mkdtemp,unlink,rmdir,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const directory = await mkdtemp(join(tmpdir(),"ac-vault-test-"));
const key = join(directory,"fixture-v1");
try {
  await writeFile(key,randomBytes(32),{ flag: "wx",mode: 0o400 });
  const vitest = join(createRequire(import.meta.url).resolve("vitest/package.json"),"..","vitest.mjs");
  const args = process.argv.slice(2);
  const defaultConfig = args.includes("--config") ? [] : ["--config","vitest.integration.config.ts"];
  const result = spawnSync(process.execPath,[vitest,"run",...defaultConfig,...args],{
    stdio: "inherit",env: { ...process.env,AGENTCONTEXT_SECRET_TEST_PROVIDER: "mongodb",
      SECRET_DEPLOYMENT_ID: "test",SECRET_KEY_DIRECTORY: directory,SECRET_ACTIVE_KEY_ID: "fixture-v1" } });
  process.exitCode = result.status ?? 1;
} finally { await unlink(key); await rmdir(directory); }
