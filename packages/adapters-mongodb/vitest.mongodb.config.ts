import { defineConfig } from "vitest/config";
// Replica-wide failpoints and DDL share one server. Keep independent-client races inside their owning test.
export default defineConfig({ test: { include: ["test/*.integration.ts"],fileParallelism: false } });
