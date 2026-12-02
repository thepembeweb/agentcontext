import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode, command }) => ({
  publicDir: command === "build" && mode !== "mock" ? false : "public",
  plugins: [react(), {
    name: "verify-live-composition",
    generateBundle(_options,bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type === "chunk" && Object.keys(output.modules).some(id =>
          /\/(?:mongodb|adapters-mongodb)\//u.test(id.replaceAll("\\","/")))) this.error("MongoDB in browser chunk " + output.fileName);
      }
      if (command !== "build" || mode === "mock" || mode === "simulated") return;
      for (const output of Object.values(bundle)) {
        if (output.fileName === "mockServiceWorker.js" || (output.type === "chunk" && Object.keys(output.modules).some(id =>
          /[/\\\\](demo-runtime|adapters-mock|mock-handlers|msw)[/\\\\]|[/\\\\]scenario-lab\.tsx$/.test(id))))
          this.error("Simulation infrastructure in live output: " + output.fileName);
      }
    }
  }],
  server: {
    proxy: {
      "/api": `http://127.0.0.1:${Number(process.env.AGENTCONTEXT_E2E_API_PORT ?? 3001)}`
    }
  },
  define: {
    "import.meta.env.VITE_RUNTIME_MODE": JSON.stringify(mode === "simulated" ? mode : mode === "mock" || (command === "serve" && mode === "development") ? "mock" : "live")
  }
}));
