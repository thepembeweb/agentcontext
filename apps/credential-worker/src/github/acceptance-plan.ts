import { TimestampDto } from "@agentcontext/contracts/timestamp";
import { createHash, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { githubId, githubRepositoryIds } from "@agentcontext/contracts/github-setup";

const id = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/u);
const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const instant = TimestampDto;
const legacyPhase = z.enum(["managed-app", "independent-pat", "agent-execution", "knowledge-ingestion",
  "local-withdrawal", "upstream-observation", "restart-recovery"]);
const phase = z.enum([...legacyPhase.options, "protected-bootstrap", "selected-provider",
  "managed-replacement", "pat-replacement", "recovery-bootstrap", "recovery-provider"]);
const allocation = z.object({
  phase, runId: id, maxRequests: z.number().int().min(0).max(1000)
}).strict();
const scope = z.object({
  accountId: githubId, repositoryIds: githubRepositoryIds.refine(ids => ids.length > 0),
  installationId: githubId, patUserId: githubId, agentWorkspaceId: id, knowledgeWorkspaceId: id
}).strict();

const common = z.object({
  campaign: id, candidate: sha, deployment: id, provider: z.enum(["mongodb", "aws-secrets-manager"]),
  deadline: instant, maxRequests: z.number().int().positive().max(4000)
});
const offlinePlan = common.extend({
  version: z.literal(1), scope, allocations: z.array(allocation.extend({ phase: legacyPhase })).min(1).max(7)
}).strict();
const deploymentPlan = common.extend({
  version: z.literal(2), baseline: sha, deploymentManifestDigest: digest,
  scope: scope.extend({
    organisationId: id, appId: githubId, appKeyFingerprint: digest, excludedRepositoryId: githubId,
    executionStrategy: z.literal("scripted-repository-investigator")
  }),
  allocations: z.array(allocation).min(1).max(phase.options.length)
}).strict();

export const GitHubAcceptancePlan = z.discriminatedUnion("version", [offlinePlan, deploymentPlan])
  .superRefine((value, context) => {
    const requests = value.allocations.reduce((total, item) => total + item.maxRequests, 0);
    if (requests > value.maxRequests ||
      new Set(value.allocations.map(item => item.phase)).size !== value.allocations.length ||
      new Set(value.allocations.map(item => item.runId)).size !== value.allocations.length) {
      context.addIssue({ code: "custom", path: ["allocations"], message: "Allocations must have unique phases and runs and fit the campaign budget" });
    }
    if (value.version === 2 && (value.scope.repositoryIds.includes(value.scope.excludedRepositoryId) ||
      value.allocations.some(item => item.maxRequests !== 0 &&
        (["protected-bootstrap","recovery-bootstrap","local-withdrawal"].includes(item.phase) ||
          (["selected-provider","recovery-provider"].includes(item.phase) && value.provider === "mongodb"))))) {
      context.addIssue({ code: "custom", message: "Invalid deployment scope or zero-request phase" });
    }
  });
type Plan = z.output<typeof GitHubAcceptancePlan>;
export type GitHubDeploymentPlan = Extract<Plan, { version: 2 }>;

function canonicalPlan(plan: Plan) {
  const scope = plan.scope;
  return [
    plan.version, plan.campaign, plan.candidate, plan.deployment, plan.provider, plan.deadline, plan.maxRequests,
    scope.accountId, [...scope.repositoryIds].sort((a,b) => a-b), scope.installationId,
    scope.patUserId, scope.agentWorkspaceId, scope.knowledgeWorkspaceId,
    [...plan.allocations].sort((a,b) => a.phase < b.phase ? -1 : 1).map(item => [item.phase, item.runId, item.maxRequests])
  ];
}

function sha256(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

/** The manifest binds this scope before the completed manifest is pinned in the signed plan. */
export function githubDeploymentScopeDigest(plan: GitHubDeploymentPlan) {
  const { organisationId, appId, appKeyFingerprint, excludedRepositoryId, executionStrategy } = plan.scope;
  return sha256(["agentcontext-github-deployment-scope-v2", canonicalPlan(plan), plan.baseline,
    organisationId, appId, appKeyFingerprint, excludedRepositoryId, executionStrategy]);
}

function planDigest(plan: Plan) {
  if (plan.version === 1) return sha256(canonicalPlan(plan));
  return sha256(["agentcontext-github-acceptance-plan-v2", githubDeploymentScopeDigest(plan), plan.deploymentManifestDigest]);
}

export function offlineGitHubPlan(value: unknown) {
  const plan = GitHubAcceptancePlan.parse(value);
  return { plan, digest: planDigest(plan),
    ...(plan.version === 2 && { deploymentScopeDigest: githubDeploymentScopeDigest(plan) }),
    providerRequests: 0, liveDispatch: false as const,
    gates: ["implementation", "selected-provider", "physical-isolation", "github-provider", "agent-workspace", "knowledge-workspace", "revocation-and-recovery"] };
}

const categories = {
  "protected-bootstrap": "bootstrap",
  "selected-provider": "provider-verification",
  "recovery-bootstrap": "bootstrap",
  "recovery-provider": "provider-verification",
  "managed-app": "live-execution",
  "independent-pat": "live-execution",
  "agent-execution": "live-execution",
  "knowledge-ingestion": "live-execution",
  "local-withdrawal": "live-execution",
  "upstream-observation": "upstream-observation",
  "restart-recovery": "live-execution",
  "managed-replacement": "live-execution",
  "pat-replacement": "live-execution"
} as const satisfies Record<z.output<typeof phase>, string>;
const signedApproval = z.object({
  approvalId: id, digest, phase, runId: id, deadline: instant,
  category: z.enum(["live-execution", "upstream-observation", "bootstrap", "provider-verification"]),
  signature: z.string().regex(/^[a-zA-Z0-9_-]{86}$/u)
}).strict();

const approvalBinding = signedApproval.pick({ approvalId:true,phase:true,runId:true }).strip();

export function gitHubApprovalBinding(value: unknown) {
  const result = approvalBinding.safeParse(value);
  return result.success ? result.data : undefined;
}

export function verifyGitHubApproval(value: unknown, plan: Plan, now: Date, verifier: KeyObject) {
  const approval = signedApproval.parse(value);
  const item = plan.allocations.find(item => item.phase === approval.phase && item.runId === approval.runId);
  const deadline = Date.parse(approval.deadline);
  if (verifier.type !== "public" || verifier.asymmetricKeyType !== "ed25519" || !item || approval.digest !== planDigest(plan) ||
    !(now.getTime() < deadline && deadline <= Date.parse(plan.deadline)) || categories[approval.phase] !== approval.category) {
    throw new Error("Approval does not match the planned phase, run, scope or deadline");
  }
  const bytes = Buffer.from(JSON.stringify([`agentcontext-github-acceptance-v${plan.version}`, approval.approvalId, approval.digest,
    approval.phase, approval.runId, approval.deadline, approval.category]));
  if (!verify(null, bytes, verifier, Buffer.from(approval.signature, "base64url"))) throw new Error("Invalid approval signature");
  return { approvalId: approval.approvalId, claimId: approval.digest + ":" + approval.phase,
    phase: approval.phase, runId: approval.runId, maxRequests: item.maxRequests, expiresAt: deadline,
    providerRequests: 0, liveDispatch: false as const };
}
