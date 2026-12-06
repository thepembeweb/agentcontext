import { createHash, type KeyObject } from "node:crypto";
import type { Clock } from "@agentcontext/ports";
import { exclusive, ledgerRoot, readSeal, syncDirectory } from "../acceptance-ledger-files";
import { offlineGitHubPlan, verifyGitHubApproval, type GitHubDeploymentPlan } from "./acceptance-plan";
import { verifyGitHubDeployment, verifyGitHubDeploymentApprovalKey } from "./acceptance-deployment";
import { verifyGitHubObservation } from "./acceptance-observation";
import { verifyGitHubActivation, type GitHubActivationProof } from "./acceptance-activation";

export const githubAcceptanceLedgerRoot = "/var/lib/github-acceptance";
type PhysicalProvider = "github" | "selected-provider-aws";

function identity(...parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function alreadyExists(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

/** The protected runtime uses the fixed ledger mount. An alternate root is for local tests. */
export async function claimGitHubAcceptanceBudget(input: {
  plan: GitHubDeploymentPlan;
  manifest: unknown;
  approval: unknown;
  verifier: KeyObject;
  clock: Clock;
  current: () => boolean;
  ledger?: string;
  activation?: GitHubActivationProof;
  observation?: unknown;
}) {
  const { approval, verifier, clock, current, ledger = githubAcceptanceLedgerRoot } = input;
  const { plan, digest } = offlineGitHubPlan(input.plan);
  if (plan.version !== 2) throw new Error("Deployment-bound approval required");
  const { manifest,digest: deploymentDigest } = verifyGitHubDeployment(input.manifest, plan);
  verifyGitHubDeploymentApprovalKey(manifest, verifier);
  const grant = verifyGitHubApproval(approval, plan, clock.now(), verifier);
  const local = grant.phase === "protected-bootstrap" || grant.phase === "selected-provider" || grant.phase === "local-withdrawal";
  let expiresAt = grant.expiresAt;
  const upstream = grant.phase === "upstream-observation";
  if ((upstream && (input.activation || input.observation === undefined)) ||
      (!upstream && (input.observation !== undefined || local === Boolean(input.activation)))) {
    throw new Error("GitHub acceptance phase requires its own authority");
  }
  if (upstream) expiresAt = verifyGitHubObservation({
    plan,deploymentDigest,approval,observation:input.observation,verifier,clock
  }).deadline;
  if (input.activation) {
    expiresAt = verifyGitHubActivation({ ...input.activation,plan,manifest,approval,verifier,clock }).expiresAt;
  }
  const assertCurrent = () => {
    if (!(clock.now().getTime() < expiresAt) || !current()) throw new Error("GitHub acceptance authority unavailable");
  };
  assertCurrent();
  await ledgerRoot(ledger);
  const campaign = identity("agentcontext-github-campaign-v2", plan.campaign);
  const seal = campaign + ".campaign";
  try { await exclusive(ledger, seal, digest); }
  catch (error) {
    if (!alreadyExists(error)) throw error;
    if (await readSeal(ledger, seal) !== digest) throw new Error("GitHub acceptance campaign allocation changed", { cause: error });
    await syncDirectory(ledger);
  }

  assertCurrent();
  const details = JSON.stringify({
    campaign: plan.campaign, deployment: plan.deployment, candidate: plan.candidate, digest,
    approvalId: grant.approvalId, phase: grant.phase, runId: grant.runId,
    maxRequests: grant.maxRequests, expiresAt
  });
  // Consume the allocation first. A crash or duplicate approval after this write leaves the phase consumed.
  await exclusive(ledger, identity("agentcontext-github-allocation-v2", campaign, grant.phase) + ".claim", details);
  await exclusive(ledger, identity("agentcontext-github-approval-v2", campaign, grant.approvalId) + ".approval", details);
  assertCurrent();

  const counts = { github: 0, "selected-provider-aws": 0 };
  return {
    phase: grant.phase,
    runId: grant.runId,
    assertCurrent,
    get counts() { return { ...counts }; },
    reserve(provider: PhysicalProvider) {
      assertCurrent();
      if (grant.phase === "protected-bootstrap" || grant.phase === "local-withdrawal" ||
          (provider === "github" && grant.phase === "selected-provider") ||
          (provider === "selected-provider-aws" && plan.provider !== "aws-secrets-manager")) {
        throw new Error("Provider request unavailable for this GitHub acceptance phase");
      }
      if (counts.github + counts["selected-provider-aws"] >= grant.maxRequests) {
        throw new Error("GitHub acceptance request allocation exhausted");
      }
      counts[provider]++;
    }
  };
}
