import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["test/*.knowledge.integration.ts"], fileParallelism: false } });
