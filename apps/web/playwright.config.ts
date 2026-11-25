import { defineConfig, devices } from "@playwright/test";

const simulated = process.env.AGENTCONTEXT_E2E_MODE === "simulated";

export default defineConfig({
  testDir: "./tests",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: {
    baseURL: "http://127.0.0.1:5173",
    trace: "retain-on-failure"
  },
  projects: [
    { name: "mock", use: { ...devices["Desktop Chrome"] }, testMatch: "**/*.spec.ts" },
    { name: "simulated", use: { ...devices["Desktop Chrome"] }, testMatch: "**/*.spec.ts" }
  ],
  webServer: simulated
    ? [
        { command: "pnpm --filter @agentcontext/api dev", url: "http://127.0.0.1:3001/api/v1/health", reuseExistingServer: false },
        { command: "pnpm dev -- --mode simulated", url: "http://127.0.0.1:5173", reuseExistingServer: false }
      ]
    : [
        { command: "pnpm dev -- --mode mock", url: "http://127.0.0.1:5173", reuseExistingServer: false }
      ]
});
