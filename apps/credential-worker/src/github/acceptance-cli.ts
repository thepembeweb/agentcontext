import { createPublicKey } from "node:crypto";
import { open } from "node:fs/promises";
import { offlineGitHubPlan, verifyGitHubApproval } from "./acceptance-plan";
import { describeGitHubDeployment, verifyGitHubDeployment, verifyGitHubDeploymentApprovalKey } from "./acceptance-deployment";
import { gitHubObservedActivationIdentity, verifyGitHubActivation } from "./acceptance-activation";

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
  const [command, first, second, third, deploymentFile, ...rest] = process.argv.slice(2);
  const [reviewerPath,evidencePath,observationsPath] = rest;
  if (command === "verify-evidence" && first && second && third && deploymentFile &&
    rest.length === 3 && reviewerPath && evidencePath && observationsPath) {
    const [planFile,manifestFile,approvalFile,verifierPem,reviewerPem,evidenceFile,observationsFile] = await Promise.all([
      file(first),file(second),file(third),file(deploymentFile),file(reviewerPath),file(evidencePath),file(observationsPath)
    ]);
    const json = (data: string) => JSON.parse(data) as unknown;
    const { plan } = offlineGitHubPlan(json(planFile));
    if (plan.version !== 2) throw new Error("Deployment-bound plan required");
    const { digest,phase,runId,expiresAt } = verifyGitHubActivation({
      ...gitHubObservedActivationIdentity.parse(json(observationsFile)),plan,manifest: json(manifestFile),
      approval: json(approvalFile),verifier: createPublicKey(verifierPem),reviewer: createPublicKey(reviewerPem),
      evidence: json(evidenceFile),hostMode:"linux-filtered",clock: { now: () => new Date() }
    });
    return { digest,phase,runId,expiresAt,providerRequests: 0,liveDispatch: false };
  }
  if (rest.length || !first) throw new Error("Invalid arguments");
  if (command === "plan" && !second) {
    return offlineGitHubPlan(JSON.parse(await file(first)) as unknown);
  }
  if (command === "manifest-digest" && !second) {
    const { digest } = describeGitHubDeployment(JSON.parse(await file(first)) as unknown);
    return { digest, providerRequests: 0, liveDispatch: false };
  }
  if (command === "verify-deployment" && second && !third) {
    const [planFile, manifestFile] = await Promise.all([file(first),file(second)]);
    const { plan } = offlineGitHubPlan(JSON.parse(planFile) as unknown);
    if (plan.version !== 2) throw new Error("Deployment-bound plan required");
    const { digest } = verifyGitHubDeployment(JSON.parse(manifestFile) as unknown,plan);
    return { digest, providerRequests: 0, liveDispatch: false };
  }
  if (command === "verify-approval" && second && third) {
    const [planFile, approval, key] = await Promise.all([file(first),file(second),file(third)]);
    const { plan } = offlineGitHubPlan(JSON.parse(planFile) as unknown);
    const verifier = createPublicKey(key);
    if (plan.version === 2) {
      if (!deploymentFile) throw new Error("Pinned deployment manifest required");
      const { manifest } = verifyGitHubDeployment(JSON.parse(await file(deploymentFile)) as unknown,plan);
      verifyGitHubDeploymentApprovalKey(manifest,verifier);
    } else if (deploymentFile) throw new Error("Unexpected deployment manifest");
    return verifyGitHubApproval(JSON.parse(approval) as unknown,plan,new Date(),verifier);
  }
  throw new Error("Unsupported acceptance command");
}

try {
  process.stdout.write(JSON.stringify(await run(), null, 2) + "\n");
} catch {
  process.stderr.write("GitHub acceptance input rejected. Use plan <plan>, manifest-digest <manifest>, verify-deployment <plan> <manifest> or verify-approval <plan> <approval> <trusted Ed25519 public key> [manifest for v2], or verify-evidence <plan> <manifest> <approval> <operator-key> <reviewer-key> <evidence> <observations>. Live dispatch is disabled.\n");
  process.exitCode = 1;
}
