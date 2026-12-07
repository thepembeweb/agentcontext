import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

import { apiOrigin } from "./e2e-ports";

export default defineConfig(({ mode, command }) => {
  const qaMode = process.env.AGENTCONTEXT_QA_MODE;
  const qa = qaMode !== undefined && qaMode !== "false";
  if (qa && (qaMode !== "true" || command !== "serve" || (mode !== "mock" && mode !== "simulated"))) {
    throw new Error("QA mode requires the isolated QA development command");
  }
  return {
    publicDir: command === "build" && mode !== "mock" ? false : "public",
    plugins: [react(), {
      name: "verify-qa-web-startup",
      configureServer(server) {
        if (qa && (server.config.server.host !== "127.0.0.1" || !server.config.plugins.some(plugin =>
          plugin.name === "agentcontext-qa-validated-startup"))) {
          throw new Error("Use pnpm qa:dev:mock or pnpm qa:dev:simulated to start QA");
        }
      }
    }, {
      name: "verify-live-composition",
      generateBundle(_options,bundle) {
        for (const output of Object.values(bundle)) {
          if (output.type === "chunk" && Object.keys(output.modules).some(id =>
            /[/\\](?:openai|mongodb|adapters-openai|adapters-mongodb)[/\\]/u.test(id))) {
            this.error("Server-only provider module in browser bundle: " + output.fileName);
          }
        }
        if (command !== "build" || mode === "mock" || mode === "simulated") return;
        for (const output of Object.values(bundle)) {
          if (output.fileName === "mockServiceWorker.js" || (output.type === "chunk" && Object.keys(output.modules).some(id =>
            /[/\\\\](demo-runtime|adapters-mock|mock-handlers|msw)[/\\\\]|[/\\\\]scenario-lab\.tsx$/.test(id))))
            this.error("Simulation infrastructure in live output: " + output.fileName);
        }
      }
    }],
    server: qa ? { host: "127.0.0.1", strictPort: true } : { proxy: { "/api": apiOrigin } },
    define: {
      "import.meta.env.VITE_QA_PROFILE": "null",
      "import.meta.env.VITE_RUNTIME_MODE": JSON.stringify(mode === "simulated" ? mode : mode === "mock" || (command === "serve" && mode === "development") ? "mock" : "live")
    }
  };
});
