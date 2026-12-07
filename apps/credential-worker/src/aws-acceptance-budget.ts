import { createHash } from "node:crypto";
import type { Clock } from "@agentcontext/ports";
import { exclusive, ledgerRoot, readSeal, syncDirectory } from "./acceptance-ledger-files";
import type { AcceptanceAuthorization } from "./aws-acceptance-plan";

const digest = (...fields: string[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
export const acceptanceLedgerRoot = "/var/lib/acceptance";

const claimName = (grant: AcceptanceAuthorization) =>
  digest("agentcontext-aws-claim-v1",grant.deploymentId,grant.campaignId,grant.approvalId);

export async function sealProviderCanary(grant: AcceptanceAuthorization, scopeDigest: string, root = acceptanceLedgerRoot) {
  if (grant.phase !== "provider") throw new Error("Wrong canary phase");
  await ledgerRoot(root);
  await exclusive(root,claimName(grant)+".provider",digest("agentcontext-aws-canary-v1",scopeDigest,grant.allocationDigest,grant.runId));
}

export async function verifyProviderCanary(grant: AcceptanceAuthorization,root = acceptanceLedgerRoot) {
  await ledgerRoot(root);
  if (grant.phase !== "provider" || await readSeal(root,claimName(grant)+".provider") !==
      digest("agentcontext-aws-canary-v1",grant.scopeDigest,grant.allocationDigest,grant.runId))
    throw new Error("Missing selected provider verification");
}

/** Production callers use the fixed protected mount. The root argument is reserved for local fixtures. */
export async function claimAcceptanceBudget(authorization: AcceptanceAuthorization,clock: Clock,current: () => boolean,
  root = acceptanceLedgerRoot) {
  const { deploymentId,campaignId,approvalId,allocationDigest,maximumProviderRequests,expiresAt } = authorization;
  const requireCurrent = () => {
    const now = clock.now().getTime();
    if (!(authorization.approvedAt <= now && now < expiresAt) || !current()) throw new Error("Acceptance authorization unavailable");
  };
  requireCurrent();
  await ledgerRoot(root);
  const campaign = digest("agentcontext-aws-campaign-v1",deploymentId,campaignId) + ".campaign";
  try { await exclusive(root,campaign,allocationDigest); }
  catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
    if (await readSeal(root,campaign) !== allocationDigest) throw new Error("Campaign allocation changed",{ cause: error });
    await syncDirectory(root);
  }
  requireCurrent();
  const claim = claimName(authorization) + ".claim";
  await exclusive(root,claim,JSON.stringify({ campaignId,approvalId,runId: authorization.runId,phase: authorization.phase,
    allocationDigest,maximumProviderRequests,expiresAt }));
  requireCurrent();
  let count = 0;
  return { get requests() { return count; }, reserve() {
    requireCurrent();
    if (count >= maximumProviderRequests) throw new Error("Acceptance request allocation exhausted");
    count++;
  } };
}
