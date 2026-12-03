import { defineConfig } from "vitest/config";
// Integration files share the replica-wide failCommand failpoint, including its off switch.
export default defineConfig({ test: { fileParallelism: false,include: ["test/*.integration.ts"] } });
