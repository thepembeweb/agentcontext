import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/*.integration.ts"],
    exclude: [...configDefaults.exclude, "test/atlassian-onboarding.integration.ts"],
    fileParallelism: false
  }
});
