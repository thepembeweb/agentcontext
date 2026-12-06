import { createHash,verify,type KeyObject } from "node:crypto";
import type { Clock } from "@agentcontext/ports";
import { z } from "zod";
import { verifyGitHubDeployment,verifyGitHubDeploymentApprovalKey } from "./acceptance-deployment";
import { verifyGitHubApproval,type GitHubDeploymentPlan } from "./acceptance-plan";

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/u);
const time = z.number().positive().int().safe();
const denials = z.object({
  noToken: z.literal("denied"),wrongToken: z.literal("denied"),wrongDeployment: z.literal("denied"),
  wrongScope: z.literal("denied"),wrongOrganisation: z.literal("denied"),wrongWorkspace: z.literal("denied"),
  wrongConnector: z.literal("denied"),wrongRepository: z.literal("denied"),wrongOperation: z.literal("denied"),
  wrongReceipt: z.literal("denied"),wrongSourceRevision: z.literal("denied"),forgedPublication: z.literal("denied"),
  browserChannel: z.literal("denied"),ordinaryPat: z.literal("denied"),normalRead: z.literal("denied")
}).strict();
const signedEvidence = z.object({
  version: z.literal(1),deploymentDigest: hash,bootNonce: hash,approvalId: id,phase: id,runId: id,
  bootStartedAt: time,observedAt: time,expiresAt: time,prestartDigest: hash,networkDigest: hash,
  selectedProviderDigest: hash,active: denials,signature: z.string().regex(/^[a-zA-Z0-9_-]{86}$/u)
}).strict();

const unavailable = () => new Error("GitHub deployment activation evidence unavailable");

export const gitHubObservedActivationIdentity = z.object({
  bootstrap: z.object({ nonce: hash,startedAt: time,prestartDigest: hash }).strict(),
  verifiedProviderDigest: hash
}).strict();

export type GitHubActivationProof = z.output<typeof gitHubObservedActivationIdentity> & {
  reviewer: KeyObject;
  evidence: unknown;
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
  if (grant.phase === "protected-bootstrap" || grant.phase === "selected-provider" || grant.phase === "local-withdrawal" ||
      grant.phase === "upstream-observation") throw unavailable();
  const { signature,...evidence } = signedEvidence.parse(input.evidence);
  if (reviewer.type !== "public" || reviewer.asymmetricKeyType !== "ed25519" ||
    createHash("sha256").update(reviewer.export({ type: "spki",format: "der" })).digest("hex") !== manifest.isolationKey ||
    !verify(null,Buffer.from(JSON.stringify(["agentcontext-github-isolation-evidence-v1",evidence])),
      reviewer,Buffer.from(signature,"base64url"))) throw unavailable();

  const now = clock.now().getTime();
  if (evidence.deploymentDigest !== digest || evidence.bootNonce !== bootstrap.nonce ||
    evidence.bootStartedAt !== bootstrap.startedAt || evidence.prestartDigest !== bootstrap.prestartDigest ||
    evidence.networkDigest !== manifest.networkPolicyDigest || evidence.selectedProviderDigest !== input.verifiedProviderDigest ||
    evidence.approvalId !== grant.approvalId || evidence.phase !== grant.phase || evidence.runId !== grant.runId ||
    !(bootstrap.startedAt <= evidence.observedAt && evidence.observedAt <= now &&
      now < evidence.expiresAt && evidence.expiresAt <= grant.expiresAt)) throw unavailable();

  return { manifest,digest,phase: grant.phase,runId: grant.runId,expiresAt: evidence.expiresAt };
}
