import { generateKeyPairSync, sign } from "node:crypto";
import { expect, it } from "vitest";
import { offlineGitHubPlan, verifyGitHubApproval } from "./acceptance-plan";

const manifest = {
  version: 1, campaign: "fixture", candidate: "a".repeat(40), deployment: "local-fixture", provider: "mongodb",
  scope: { accountId: 40, repositoryIds: [60, 61], installationId: 30, patUserId: 50,
    agentWorkspaceId: "agents", knowledgeWorkspaceId: "knowledge" },
  deadline: "2027-01-02T00:00:00Z", maxRequests: 20,
  allocations: [{ phase: "managed-app", runId: "the-approved-run", maxRequests: 20 }]
};
it("builds a zero-dispatch offline plan and rejects ambiguous or oversized campaign allocations", () => {
  const result = offlineGitHubPlan(manifest);
  expect(result).toMatchObject({ providerRequests: 0, liveDispatch: false });
  expect(offlineGitHubPlan({ ...manifest, scope: { ...manifest.scope, repositoryIds: [61,60] } }).digest).toBe(result.digest);
  expect(() => offlineGitHubPlan({ ...manifest, maxRequests: 19 })).toThrow();
  expect(() => offlineGitHubPlan({ ...manifest, scope: { ...manifest.scope, repositoryIds: [60,60] } })).toThrow();
  expect(() => offlineGitHubPlan({ ...manifest, allocations: [...manifest.allocations, ...manifest.allocations] })).toThrow();
});
it("binds external operator approval to the exact plan, run and exclusive deadline", () => {
  const { plan, digest } = offlineGitHubPlan(manifest);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const approval = { approvalId: "one", digest, phase: "managed-app", runId: "the-approved-run",
    deadline: "2027-01-01T01:00:00Z", category: "live-execution" };
  const signature = sign(null, Buffer.from(JSON.stringify(["agentcontext-github-acceptance-v1", approval.approvalId,
    digest, approval.phase, approval.runId, approval.deadline, approval.category])), privateKey).toString("base64url");
  const now = new Date("2027-01-01T00:00:00Z");
  expect(verifyGitHubApproval({ ...approval, signature }, plan, now, publicKey)).toMatchObject({ providerRequests: 0, liveDispatch: false, maxRequests: 20 });
  expect(() => verifyGitHubApproval({ ...approval, signature, runId: "other" }, plan, now, publicKey)).toThrow();
  expect(() => verifyGitHubApproval({ ...approval, signature, approvalId: "other" }, plan, now, publicKey)).toThrow();
  expect(() => verifyGitHubApproval({ ...approval, signature }, plan, new Date(approval.deadline), publicKey)).toThrow();
});
