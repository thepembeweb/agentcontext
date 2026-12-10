import { defineConfig, devices } from "@playwright/test";

const mode = process.env.AGENTCONTEXT_ATLASSIAN_BROWSER_MODE ?? "simulated";
if (mode !== "mock" && mode !== "simulated") throw new Error("Select mock or simulated Atlassian browser mode");
const port = mode === "mock" ? 37551 : 37552;
const vitePort = port + 10;
const origin = "https://127.0.0.1:" + port;
const env = {
  AGENTCONTEXT_ATLASSIAN_BROWSER: "true",
  AGENTCONTEXT_ATLASSIAN_BROWSER_PORT: String(port),
  AGENTCONTEXT_ATLASSIAN_VITE_PORT: String(vitePort),
  AGENTCONTEXT_MONGO_TEST: "local-replica",
  AGENTCONTEXT_TEST_STACK: "m611a"
};

export default defineConfig({
  testDir: "./tests",
  testMatch: "**/atlassian-protected.e2e.ts",
  timeout: 150_000,
  workers: 1,
  outputDir: "./test-results/atlassian-" + mode,
  reporter: "list",
  use: { ...devices["Desktop Chrome"], baseURL: origin, ignoreHTTPSErrors: true, trace: "retain-on-failure", actionTimeout: 20_000,
    // The static app, service worker and API all use this disposable loopback HTTPS origin.
    launchOptions: { args: ["--ignore-certificate-errors"] } },
  projects: [{ name: mode }],
  webServer: [
    { command: "pnpm exec vite --config vite.atlassian.config.ts --host 127.0.0.1 --strictPort --port " + vitePort + " --mode " + mode,
      url: "http://127.0.0.1:" + vitePort, env, reuseExistingServer: false, timeout: 120_000,
      gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 } },
    { command: "pnpm --filter @agentcontext/credential-worker exec tsx test/atlassian-browser-fixture.ts",
      url: origin + "/__atlassian-browser/ready", ignoreHTTPSErrors: true, env, reuseExistingServer: false, timeout: 120_000,
      gracefulShutdown: { signal: "SIGTERM", timeout: 15_000 } }
  ]
});
