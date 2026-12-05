import { createPublicKey } from "node:crypto";
import { open } from "node:fs/promises";
import { offlineGitHubPlan, verifyGitHubApproval } from "./acceptance-plan";

async function file(path: string) {
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 16_384) throw new Error("Input must be a bounded local file");
    const buffer = Buffer.alloc(16_385);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead >= buffer.length) throw new Error("Input is too large");
    return buffer.toString("utf8", 0, bytesRead);
  } finally { await handle.close(); }
}

async function run() {
  const [command, planPath, approvalPath, keyPath, ...rest] = process.argv.slice(2);
  if (rest.length || !planPath) throw new Error("Missing arguments");
  if (command === "plan" && !approvalPath && !keyPath) {
    return offlineGitHubPlan(JSON.parse(await file(planPath)) as unknown);
  }
  if (command === "verify-approval" && approvalPath && keyPath) {
    const [plan, approval, key] = await Promise.all([file(planPath), file(approvalPath), file(keyPath)]);
    return verifyGitHubApproval(JSON.parse(approval) as unknown, offlineGitHubPlan(JSON.parse(plan) as unknown).plan,
      new Date(), createPublicKey(key));
  }
  throw new Error("Unsupported acceptance command");
}

try {
  process.stdout.write(JSON.stringify(await run(), null, 2) + "\n");
} catch {
  process.stderr.write("GitHub acceptance input rejected. Use plan <manifest> or verify-approval <manifest> <approval> <trusted Ed25519 public key>. Live dispatch is disabled.\n");
  process.exitCode = 1;
}
