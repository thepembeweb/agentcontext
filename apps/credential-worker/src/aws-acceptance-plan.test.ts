import { describe, expect, it } from "vitest";
import { acceptanceGates, acceptancePlan, authenticatedMongoUri, describePlan, planDigest, validateLiveApproval, verifyEvidence } from "./aws-acceptance-plan";

const hash = (ch: string) => ch.repeat(64);
const account = "123456789012";
const arn = (name: string) => `arn:aws:lambda:af-south-1:${account}:function:${name}`;
const raw = {
  schemaVersion: 1,baselineSha: "a".repeat(40),candidateSha: "b".repeat(40),
  deploymentId: "acceptance",namespace: "acceptance",database: "ac_m68e_acceptance",
  organisationId: "org",workspaceId: "workspace",connectorId: "installation",account,partition: "aws",dedicatedNonProduction: true,region: "af-south-1",
  workloadPrincipal: "arn:aws:iam::987654321098:role/agentcontext-acceptance",
  workloadRoleId: "AROA" + "A".repeat(17),customerRoleArn: `arn:aws:iam::${account}:role/agentcontext/AgentContext-${"c".repeat(40)}`,
  customerRoleId: "AROA" + "B".repeat(17),provider: { type: "mongodb",deployment: "acceptance" },
  approvedFunctions: [arn("allowed")],excludedFunction: arn("excluded"),maximumProviderRequests: 100,
  maximumCostUsdMicros: 500_000,maximumDurationSeconds: 1200,maximumObservationAttempts: 4,observationIntervalSeconds: 10
};

describe("controlled AWS acceptance plan",() => {
  it("plans without provider dispatch and leaves live gates unexecuted",() => {
    const plan = acceptancePlan.parse(raw);
    expect(describePlan(plan)).toMatchObject({ mode: "plan",providerRequestsMade: 0,scopeDigest: planDigest(plan),
      defaultLogGroups: ["/aws/lambda/allowed"],gates: [{ id: "offline-plan",status: "passed" },
        ...acceptanceGates.slice(1).map(id => ({ id,status: "not-run" }))] });
  });
  it.each([
    { account: undefined },{ region: undefined },{ workloadRoleId: "arn" },{ customerRoleArn: raw.workloadPrincipal },
    { provider: undefined },{ namespace: "*" },{ approvedFunctions: [arn("*")] },{ approvedFunctions: [raw.excludedFunction] },
    { approvedFunctions: ["arn:aws:lambda:eu-west-1:123456789012:function:elsewhere"] },
    { maximumProviderRequests: 251 },{ maximumDurationSeconds: 30 },{ externalId: "should never be accepted" },
    { provider: { type: "aws-secrets-manager",account: "987654321098",region: "af-south-1" } }
  ])("rejects out-of-scope configuration %j",patch => expect(acceptancePlan.safeParse({ ...raw,...patch }).success).toBe(false));
  it("requires authenticated TLS MongoDB configuration",() => {
    expect(authenticatedMongoUri("mongodb://user:pass@database/?tls=true")).toContain("tls=true");
    expect(authenticatedMongoUri("mongodb+srv://user:pass@database/")).toContain("mongodb+srv:");
    for (const uri of ["mongodb://database/?tls=true","mongodb://user:pass@database/",
      "mongodb+srv://user:pass@database/?tls=false","mongodb://user:pass@database/?tls=true&tlsInsecure=true"]) {
      expect(() => authenticatedMongoUri(uri)).toThrow();
    }
  });
  it("does not elevate a read-only approval to an IAM change or accept stale and mismatched approvals",() => {
    const plan = acceptancePlan.parse(raw);
    const approvedAt = "2026-08-13T10:00:00Z", expiresAt = "2026-08-13T10:25:00Z";
    const allocation = { approvalId: "read-approval",runId: "graph-run",phase: "runtime",category: "read-only",operator: "operator",
      reference: "approval-12",approvedAt,expiresAt,maximumProviderRequests: 60,maximumDurationSeconds: 1200 };
    const grant = { schemaVersion: 2,campaignId: "test-campaign",scopeDigest: planDigest(plan),candidateSha: plan.candidateSha,
      deploymentId: plan.deploymentId,selectedProvider: plan.provider,deploymentDigest: hash("b"),enrollmentDigest: hash("a"),
      approvals: [allocation] };
    const now = Date.parse(approvedAt) + 1;
    const read = (rawApproval: unknown,time = now,runId = "graph-run") =>
      validateLiveApproval(rawApproval,plan,"runtime","read-only",runId,time);
    expect(read(grant).expiresAt).toBe(Date.parse(approvedAt) + 1_200_000);
    for (const invalid of [undefined,{ ...grant,campaignId: undefined },{ ...grant,enrollmentDigest: undefined },
      { ...grant,candidateSha: "0".repeat(40) },{ ...grant,deploymentId: "other" },{ ...grant,scopeDigest: hash("0") },
      { ...grant,selectedProvider: { type: "mongodb",deployment: "other" } },
      { ...grant,approvals: [{ ...allocation,approvalId: undefined }] },
      { ...grant,approvals: [{ ...allocation,phase: "provider" }] },
      { ...grant,approvals: [{ ...allocation,category: "trust-change" }] },
      { ...grant,approvals: [allocation,{ ...allocation,approvalId: "onboard",phase: "onboarding",runId: "onboard" }] }]) {
      expect(() => read(invalid)).toThrow();
    }
    expect(() => read(grant,now,"wrong-run")).toThrow();
    expect(() => read(grant,Date.parse(expiresAt))).toThrow();
    expect(() => read(grant,Date.parse(approvedAt)-1)).toThrow();
  });
  it("binds evidence to the exact plan and retains the independent evidence requirement",() => {
    const plan = acceptancePlan.parse(raw);
    const evidence = { schemaVersion: 1,scopeDigest: planDigest(plan),candidateSha: plan.candidateSha,
      deploymentId: plan.deploymentId,baselineSha: plan.baselineSha,selectedProvider: "mongodb",mode: "fixture",
      startedAt: "2026-08-13T10:00:00Z",completedAt: "2026-08-13T10:01:00Z",providerRequests: 0,approvalReferences: [],
      gates: acceptanceGates.map(id => ({ id,status: "not-run",evidenceDigests: [] })) };
    expect(verifyEvidence(evidence,plan)).toMatchObject({ mode: "fixture",requiresIndependentEvidenceReview: true });
    expect(() => verifyEvidence({ ...evidence,candidateSha: "0".repeat(40) },plan)).toThrow();
    expect(() => verifyEvidence({ ...evidence,gates: [
      { id: "offline-plan",status: "observed",evidenceDigests: [] },...evidence.gates.slice(1)
    ] },plan)).toThrow();
  });
});
