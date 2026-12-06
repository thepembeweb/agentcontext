import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import type { Clock } from "@agentcontext/ports";
import type { AcceptanceAuthorization } from "./aws-acceptance-plan";

const digest = (...fields: string[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
export const acceptanceLedgerRoot = "/var/lib/acceptance";

async function ledgerRoot(root: string) {
  if (!isAbsolute(root) || normalize(root) !== root || await realpath(root) !== root) throw new Error("Invalid acceptance ledger root");
  const stat = await lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) throw new Error("Unsafe acceptance ledger root");
}

async function syncDirectory(root: string) {
  if (process.platform === "win32") return;
  const dir = await open(root,"r");
  try { await dir.sync(); } finally { await dir.close(); }
}

const noFollow = constants.O_NOFOLLOW ?? 0;
async function exclusive(root: string,name: string,value: string) {
  const handle = await open(join(root,name),constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow,0o600);
  // A partial write is a consumed claim. Never unlink a claim after an uncertain write.
  try { await handle.writeFile(value,"utf8"); await handle.sync(); }
  finally { await handle.close(); }
  await syncDirectory(root);
}

async function readSeal(root: string,name: string) {
  const path = join(root,name);
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size !== 64 ||
      (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) throw new Error("Unsafe campaign seal");
  const file = await open(path,constants.O_RDONLY | noFollow);
  try { return await file.readFile("utf8"); }
  finally { await file.close(); }
}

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
