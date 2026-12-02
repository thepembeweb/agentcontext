import { defineConfig, devices } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const simulated = process.env.AGENTCONTEXT_E2E_MODE === "simulated";
const webPort = Number(process.env.AGENTCONTEXT_E2E_WEB_PORT ?? 5173);
const apiPort = Number(process.env.AGENTCONTEXT_E2E_API_PORT ?? 3001);
if (![webPort,apiPort].every(p => Number.isInteger(p) && p > 0 && p <= 65535)) throw new Error("Invalid E2E port");
const baseURL = `http://127.0.0.1:${webPort}`;
const webServer = { command: `pnpm dev --mode ${simulated ? "simulated" : "mock"} --host 127.0.0.1 --port ${webPort} --strictPort`,
  url: baseURL,reuseExistingServer: false };
const bootstrapPath = process.env.AGENTCONTEXT_E2E_BOOTSTRAP_PATH ?? join(tmpdir(), `agentcontext-e2e-${randomUUID()}.json`);
const shutdownToken = process.env.AGENTCONTEXT_E2E_SHUTDOWN_TOKEN ?? randomUUID();
if (simulated) {
  process.env.AGENTCONTEXT_E2E_BOOTSTRAP_PATH = bootstrapPath;
  process.env.AGENTCONTEXT_E2E_SHUTDOWN_TOKEN = shutdownToken;
}

export default defineConfig({
  testDir: "./tests",
  ...(simulated ? { globalTeardown: "./tests/e2e-teardown.ts" } : {}),
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  reporter: "list",
  use: {
    baseURL,
    trace: "retain-on-failure"
  },
  projects: [
    { name: "mock", use: { ...devices["Desktop Chrome"] }, testMatch: "**/*.spec.ts" },
    { name: "simulated", use: { ...devices["Desktop Chrome"] }, testMatch: "**/*.spec.ts" }
  ],
  webServer: simulated
    ? [
        {
          command: "pnpm --filter @agentcontext/api exec tsx scripts/e2e-server.ts",
          url: `http://127.0.0.1:${apiPort}/api/v1/health`,
          reuseExistingServer: false,
          env: { AGENTCONTEXT_BOOTSTRAP_PATH: bootstrapPath, AGENTCONTEXT_E2E_SHUTDOWN_TOKEN: shutdownToken }
        },
        webServer
      ]
    : [webServer]
});
