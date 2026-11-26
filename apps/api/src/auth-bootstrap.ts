import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { SystemClock } from "@agentcontext/demo-runtime";
import { bootstrapPath, createBootstrap } from "./bootstrap";
import { ScryptPasswordHasher } from "./security";

async function passwordPrompt(prompt: string): Promise<string> {
  if (!stdin.isTTY || !stdout.isTTY) throw new Error("Bootstrap requires an interactive terminal");
  stdout.write(prompt);
  const wasRaw = stdin.isRaw;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let password = "";
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      stdout.write("\n");
    };
    const onData = (chunk: string) => {
      for (const character of chunk) {
        if (character === "\u0003") {
          cleanup();
          reject(new Error("Bootstrap cancelled"));
          return;
        }
        if (character === "\r" || character === "\n") {
          cleanup();
          resolve(password);
          return;
        }
        if (character === "\u007f" || character === "\b") password = password.slice(0, -1);
        else if (character >= " " && character !== "\u007f" && password.length < 129) password += character;
      }
    };
    stdin.on("data", onData);
  });
}

async function main(): Promise<void> {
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
