import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["test/*.retrieval.integration.ts"],fileParallelism: false } });
