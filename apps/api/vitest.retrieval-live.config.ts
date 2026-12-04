import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["test/live.retrieval.acceptance.ts"],fileParallelism: false } });
