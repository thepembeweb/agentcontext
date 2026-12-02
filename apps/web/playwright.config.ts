import { defineConfig, devices } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { apiOrigin, webOrigin, webPort } from "./e2e-ports";

const simulated = process.env.AGENTCONTEXT_E2E_MODE === "simulated";
const bootstrapPath = process.env.AGENTCONTEXT_E2E_BOOTSTRAP_PATH ?? join(tmpdir(), `agentcontext-e2e-${randomUUID()}.json`);
const shutdownToken = process.env.AGENTCONTEXT_E2E_SHUTDOWN_TOKEN ?? randomUUID();
if (simulated) {
  process.env.AGENTCONTEXT_E2E_BOOTSTRAP_PATH = bootstrapPath;
  process.env.AGENTCONTEXT_E2E_SHUTDOWN_TOKEN = shutdownToken;
}

export default defineConfig({
  testDir: "./tests",
  outputDir: simulated ? "./test-results/simulated" : "./test-results/mock",
  ...(simulated ? { globalTeardown: "./tests/e2e-teardown.ts" } : {}),
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  reporter: "list",
  use: {
    baseURL: webOrigin,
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
          url: apiOrigin + "/api/v1/health",
          reuseExistingServer: false,
          env: { AGENTCONTEXT_BOOTSTRAP_PATH: bootstrapPath, AGENTCONTEXT_E2E_SHUTDOWN_TOKEN: shutdownToken }
        },
        { command: `pnpm exec vite --host 127.0.0.1 --port ${webPort} --strictPort --mode simulated`, url: webOrigin, reuseExistingServer: false }
      ]
    : [
        { command: `pnpm exec vite --host 127.0.0.1 --port ${webPort} --strictPort --mode mock`, url: webOrigin, reuseExistingServer: false }
      ]
});
