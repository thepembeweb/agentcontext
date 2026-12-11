import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vite";
import base from "./vite.config";

export default defineConfig(async env => {
  if (env.command !== "serve" || process.env.AGENTCONTEXT_ATLASSIAN_BROWSER !== "true") {
    throw new Error("Use the protected Atlassian Playwright fixture");
  }
  if (typeof base !== "function") throw new Error("Expected the workspace Vite configuration factory");
  return mergeConfig(await base(env), {
    resolve: { alias: {
      "@agentcontext/mock-handlers": fileURLToPath(new URL("./tests/atlassian-browser-mock.ts", import.meta.url))
    } },
    server: { hmr: false }
  });
});
