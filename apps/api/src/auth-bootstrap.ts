import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { SystemClock } from "@agentcontext/demo-runtime";
import { bootstrapPath, createBootstrap } from "./bootstrap";
import { ScryptPasswordHasher } from "./security";

import { rejectQaMode } from "./qa-environment";
import { passwordPrompt } from "./password-prompt";

async function main(): Promise<void> {
  rejectQaMode(process.env);
  if (!stdin.isTTY || !stdout.isTTY) throw new Error("Bootstrap requires an interactive terminal");
  const reader = createInterface({ input: stdin, output: stdout });
  const email = await reader.question("Owner email: ");
  const displayName = await reader.question("Owner display name: ");
  reader.close();
  const password = await passwordPrompt("Password (hidden): ");
  const confirmation = await passwordPrompt("Confirm password (hidden): ");
  if (password !== confirmation) throw new Error("Passwords do not match");
  const path = bootstrapPath();
  await createBootstrap({ email, displayName, password, path, clock: new SystemClock(), hasher: new ScryptPasswordHasher() });
  console.log(`Bootstrap owner saved to ${path}. Start the simulated API to load it.`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error && "code" in error && error.code === "EEXIST"
    ? "Bootstrap already exists; it was not overwritten"
    : error instanceof Error ? error.message : "Unexpected bootstrap failure";
  console.error(`Bootstrap failed: ${message}`);
  process.exitCode = 1;
});
