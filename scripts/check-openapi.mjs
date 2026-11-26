import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { openApiDocument } from "../packages/contracts/src/openapi.ts";

const openApiPath = fileURLToPath(
  new URL("../packages/contracts/openapi.json", import.meta.url)
);
const expected = `${JSON.stringify(openApiDocument, null, 2)}\n`;
const actual = (await readFile(openApiPath, "utf8")).replaceAll("\r\n", "\n");

if (actual !== expected) {
  console.error(
    "packages/contracts/openapi.json is stale. Run `pnpm --filter @agentcontext/contracts generate:openapi` and commit the result."
  );
  process.exitCode = 1;
} else {
  console.log("OpenAPI document is up to date.");
}
