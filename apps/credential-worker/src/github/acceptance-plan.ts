import { createHash, verify } from "node:crypto";
import { z } from "zod";
import { githubId, githubRepositoryIds } from "@agentcontext/contracts/github-setup";

const id = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/u);
const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const instant = z.string().datetime();
const phase = z.enum(["managed-app", "independent-pat", "agent-execution", "knowledge-ingestion", "local-withdrawal", "upstream-observation", "restart-recovery"]);
const allocation = z.object({
  phase, runId: id, maxRequests: z.number().int().min(0).max(1000)
}).strict();

const phaseAllocations = z.array(allocation).min(1).max(7);
const scope = z.object({
  accountId: githubId, repositoryIds: githubRepositoryIds.refine(ids => ids.length > 0),
  installationId: githubId, patUserId: githubId, agentWorkspaceId: id, knowledgeWorkspaceId: id
}).strict();

export const GitHubAcceptancePlan = z.object({
  version: z.literal(1), campaign: id, candidate: sha, deployment: id,
  provider: z.enum(["mongodb", "aws-secrets-manager"]), scope, deadline: instant,
  maxRequests: z.number().int().positive().max(4000), allocations: phaseAllocations
}).strict().superRefine((value, context) => {
  const requests = value.allocations.reduce((total, item) => total + item.maxRequests, 0);
  if (requests > value.maxRequests ||
    new Set(value.allocations.map(item => item.phase)).size !== value.allocations.length ||
    new Set(value.allocations.map(item => item.runId)).size !== value.allocations.length) {
    context.addIssue({ code: "custom", path: ["allocations"], message: "Allocations must have unique phases and runs and fit the campaign budget" });
  }
});
type Plan = z.infer<typeof GitHubAcceptancePlan>;

function planDigest(plan: Plan) {
  const scopeValues = plan.scope;
  return createHash("sha256").update(JSON.stringify([
    plan.version, plan.campaign, plan.candidate, plan.deployment, plan.provider, plan.deadline, plan.maxRequests,
    scopeValues.accountId, [...scopeValues.repositoryIds].sort((a,b) => a-b), scopeValues.installationId,
    scopeValues.patUserId, scopeValues.agentWorkspaceId, scopeValues.knowledgeWorkspaceId,
    [...plan.allocations].sort((a,b) => a.phase < b.phase ? -1 : 1).map(item => [item.phase, item.runId, item.maxRequests])
  ])).digest("hex");
}

export function offlineGitHubPlan(value: unknown) {
  const plan = GitHubAcceptancePlan.parse(value);
  return { plan, digest: planDigest(plan), providerRequests: 0, liveDispatch: false as const,
    gates: ["implementation", "selected-provider", "physical-isolation", "github-provider", "agent-workspace", "knowledge-workspace", "revocation-and-recovery"] };
}

const signedApproval = z.object({
  approvalId: id, digest, phase, runId: id, deadline: instant, category: z.enum(["live-execution", "upstream-observation"]),
  signature: z.string().regex(/^[a-zA-Z0-9_-]{86}$/u)
}).strict();

export function verifyGitHubApproval(value: unknown, plan: Plan, now: Date, verifier: import("node:crypto").KeyObject) {
  const approval = signedApproval.parse(value);
  const item = plan.allocations.find(item => item.phase === approval.phase && item.runId === approval.runId);
  const deadline = Date.parse(approval.deadline);
  const upstream = approval.phase === "upstream-observation";
  if (verifier.type !== "public" || verifier.asymmetricKeyType !== "ed25519" || !item || approval.digest !== planDigest(plan) ||
    !(now.getTime() < deadline && deadline <= Date.parse(plan.deadline)) || upstream !== (approval.category === "upstream-observation")) {
    throw new Error("Approval does not match the planned phase, run, scope or deadline");
  }
  const bytes = Buffer.from(JSON.stringify(["agentcontext-github-acceptance-v1", approval.approvalId, approval.digest,
    approval.phase, approval.runId, approval.deadline, approval.category]));
  if (!verify(null, bytes, verifier, Buffer.from(approval.signature, "base64url"))) throw new Error("Invalid approval signature");
  return { approvalId: approval.approvalId, claimId: approval.digest + ":" + approval.phase,
    phase: approval.phase, runId: approval.runId, maxRequests: item.maxRequests, providerRequests: 0, liveDispatch: false as const };
}
