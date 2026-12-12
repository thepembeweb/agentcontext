import eslint from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/public/mockServiceWorker.js",
      "**/*.config.tsbuildinfo"
    ]
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Preserve the vendored generic inference types under the project TypeScript checks.
    files: ["packages/rest-core/src/lib/*.ts", "packages/rest-open-api/src/lib/types.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-empty-object-type": "off"
    }
  },
  {
    files: ["**/*.{js,mjs,cjs}"],
    languageOptions: {
      globals: globals.node
    }
  },
  {
    files: ["**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { "argsIgnorePattern": "^_", "varsIgnorePattern": "^_" }
      ]
    }
  }
);
