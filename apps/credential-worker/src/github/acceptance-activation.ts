import { createHash,verify,type KeyObject } from "node:crypto";
import type { Clock } from "@agentcontext/ports";
import { canonicalJson } from "@agentcontext/domain";
import { z } from "zod";
import { githubObservedHost,verifyGitHubDeployment,verifyGitHubDeploymentApprovalKey,verifyGitHubObservedHost,type GitHubObservedHost } from "./acceptance-deployment";
import { gitHubApprovalBinding,verifyGitHubApproval,type GitHubDeploymentPlan } from "./acceptance-plan";
import { githubIsolationConfirmation } from "./workload-requests";

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/u);
const time = z.number().positive().int().safe();
const denials = z.object({
  noToken: z.literal("denied"),wrongToken: z.literal("denied"),wrongDeployment: z.literal("denied"),
  wrongScope: z.literal("denied"),wrongOrganisation: z.literal("denied"),wrongWorkspace: z.literal("denied"),
  wrongOperation: z.literal("denied"),malformedReceipt: z.literal("denied"),
  malformedSourceRevision: z.literal("denied"),forgedPublication: z.literal("denied"),
  browserChannel: z.literal("denied"),ordinaryPat: z.literal("denied"),normalRead: z.literal("denied")
}).strict();
export const githubActivationEvidence = z.object({
  version: z.literal(2),deploymentDigest: hash,bootNonce: hash,approvalId: id,phase: id,runId: id,
  bootStartedAt: time,observedAt: time,expiresAt: time,prestartDigest: hash,host: githubObservedHost,
  selectedProviderDigest: hash,active: denials,authenticated:githubIsolationConfirmation
}).strict();
const signedEvidence = githubActivationEvidence.extend({ signature: z.string().regex(/^[a-zA-Z0-9_-]{86}$/u) });

const evidenceBinding = githubActivationEvidence.pick({ approvalId:true,phase:true,runId:true }).strip();

export function githubActivationMatchesApproval(approval: unknown,evidence: unknown) {
  const grant = gitHubApprovalBinding(approval);
  if (!grant) return false;
  // Withdrawal requires the signed approval and an evidence snapshot, without a matching activation attestation.
  if (grant.phase === "local-withdrawal") return true;
  const parsed = evidenceBinding.safeParse(evidence);
  return parsed.success && parsed.data.approvalId === grant.approvalId &&
    parsed.data.phase === grant.phase && parsed.data.runId === grant.runId;
}

const unavailable = () => new Error("GitHub deployment activation evidence unavailable");

export const gitHubObservedActivationIdentity = z.object({
  bootstrap: z.object({ nonce: hash,startedAt: time,prestartDigest: hash }).strict(),
  verifiedProviderDigest: hash,authenticatedIsolationDigest:hash
}).strict();

export type GitHubActivationProof = z.output<typeof gitHubObservedActivationIdentity> & {
  reviewer: KeyObject;
  evidence: unknown;
  hostMode: GitHubObservedHost["mode"];
};
type ActivationInput = GitHubActivationProof & {
  plan: GitHubDeploymentPlan;
  manifest: unknown;
  approval: unknown;
  verifier: KeyObject;
  clock: Clock;
};

/** Compare attestations with identities obtained from trusted bootstrap and canary observations. */
export function verifyGitHubActivation(input: ActivationInput) {
  const { plan,approval,verifier,reviewer,bootstrap,clock } = input;
  const { manifest,digest } = verifyGitHubDeployment(input.manifest,plan);
  verifyGitHubDeploymentApprovalKey(manifest,verifier);
  const grant = verifyGitHubApproval(approval,plan,clock.now(),verifier);
  if (["protected-bootstrap","selected-provider","recovery-bootstrap","recovery-provider","local-withdrawal","upstream-observation"]
    .includes(grant.phase)) throw unavailable();
  const { signature,...evidence } = signedEvidence.parse(input.evidence);
  if (reviewer.type !== "public" || reviewer.asymmetricKeyType !== "ed25519" ||
    createHash("sha256").update(reviewer.export({ type: "spki",format: "der" })).digest("hex") !== manifest.isolationKey ||
    !verify(null,Buffer.from(canonicalJson(["agentcontext-github-isolation-evidence-v3",evidence])),
      reviewer,Buffer.from(signature,"base64url"))) throw unavailable();

  verifyGitHubObservedHost(evidence.host,manifest,input.hostMode);
  const now = clock.now().getTime();
  if (evidence.deploymentDigest !== digest || evidence.bootNonce !== bootstrap.nonce ||
    evidence.bootStartedAt !== bootstrap.startedAt || evidence.prestartDigest !== bootstrap.prestartDigest ||
    evidence.selectedProviderDigest !== input.verifiedProviderDigest ||
    evidence.authenticated.bootNonce !== bootstrap.nonce || evidence.authenticated.digest !== input.authenticatedIsolationDigest ||
    evidence.approvalId !== grant.approvalId || evidence.phase !== grant.phase || evidence.runId !== grant.runId ||
    !(bootstrap.startedAt <= evidence.observedAt && evidence.observedAt <= now &&
      now < evidence.expiresAt && evidence.expiresAt <= grant.expiresAt)) throw unavailable();

  return { manifest,digest,phase: grant.phase,runId: grant.runId,expiresAt: evidence.expiresAt };
}
