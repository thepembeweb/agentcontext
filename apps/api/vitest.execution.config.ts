import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["test/*.execution.integration.ts"] } });
