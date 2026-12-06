import { expect, it } from "vitest";
import { channelProbes, checkActivation, deploymentDigest, deploymentManifest } from "./aws-acceptance-deployment";
import type { AcceptanceAuthorization } from "./aws-acceptance-plan";

const hash = (byte: string) => byte.repeat(64);
const start = Date.parse("2026-12-01T10:00:00Z");
const observedAt = new Date(start + 1000).toISOString(),expiresAt = new Date(start + 60000).toISOString();
const manifest = deploymentManifest.parse({ schemaVersion: 1,deploymentId: "isolated",candidateSha: "b".repeat(40),
  scopeDigest: hash("1"),provider: "mongodb",workloadPrincipal: "arn:aws:iam::123456789012:role/test-runtime",workloadRoleId: "AROA",
  ordinaryImage: hash("2"),protectedImage: hash("3"),ordinaryUid: "10001:10001",protectedUid: "10002:10001",
  ordinaryMongoRole: hash("4"),protectedMongoRole: hash("5"),mounts: hash("6"),network: hash("7"),
  channelToken: hash("8"),projectionKey: hash("9") });
const grant: AcceptanceAuthorization = {
  approvalId: "runtime-grant",campaignId: "campaign",deploymentId: manifest.deploymentId,scopeDigest: manifest.scopeDigest,
  deploymentDigest: deploymentDigest(manifest),enrollmentDigest: hash("a"),phase: "runtime",runId: "runtime",category: "read-only",
  allocationDigest: hash("b"),operator: "operator",reference: "ticket",approvedAt: start-60_000,expiresAt: start+120_000,
  maximumDurationSeconds: 180,maximumProviderRequests: 20
};
const provider: AcceptanceAuthorization = { ...grant,phase: "provider",runId: "provider",approvalId: "provider-grant" };
const evidence = {
  schemaVersion: 1,deploymentDigest: grant.deploymentDigest,bootNonce: hash("c"),approvalId: grant.approvalId,
  operator: grant.operator,reviewer: "independent-reviewer",observedAt,expiresAt,enrollmentDigest: grant.enrollmentDigest,
  prestart: { observedAt: new Date(start-1000).toISOString(),channel: "not-running",mountsAbsent: true,sdkAbsent: true,
    ambientCredentialsAbsent: true,mongoSecretsDenied: true,containerControlsVerified: true },
  active: Object.fromEntries(channelProbes.map(name => [name,"denied"])),
  network: { metadata: "denied",containerCredentials: "denied",directAws: "denied",protectedTcp: "denied",policyVerified: true },
  selectedProvider: { type: "mongodb",approvalId: provider.approvalId,runId: provider.runId,
    observedAt,exactVersionVerified: true,ordinaryDenied: true }
};
const validate = (raw: unknown,deployment = manifest,now = start+2000) =>
  checkActivation(raw,deployment,grant,evidence.bootNonce,start,provider,now);

it("accepts complete checks bound to the matching boot and selected-provider allocation",() => {
  expect(validate(evidence)).toBe(Date.parse(expiresAt));
  for (const patch of [{ ordinaryImage: hash("9") },{ protectedImage: hash("9") },{ ordinaryMongoRole: hash("3") },
    { protectedMongoRole: hash("2") },{ network: hash("f") },{ mounts: hash("f") },{ channelToken: hash("f") },
    { workloadRoleId: "changed" },{ candidateSha: "f".repeat(40) },{ provider: "aws-secrets-manager" as const }])
    expect(() => validate(evidence,{ ...manifest,...patch })).toThrow();
  expect(() => validate(evidence,manifest,Date.parse(expiresAt))).toThrow();
});

it("requires actual channel, provider and network denials and a separate reviewer",() => {
  for (const patch of [
    { operator: "other" },{ reviewer: "operator" },{ bootNonce: hash("f") },{ approvalId: "other" },
    { enrollmentDigest: hash("f") },{ active: undefined },{ active: { ...evidence.active,wrongScope: "unavailable" } },
    { active: { ...evidence.active,normalRead: "inconclusive" } },
    { prestart: { ...evidence.prestart,mountsAbsent: false } },{ prestart: { ...evidence.prestart,channel: "inconclusive" } },
    { prestart: { ...evidence.prestart,mongoSecretsDenied: false } },
    { prestart: { ...evidence.prestart,ambientCredentialsAbsent: false } },{ prestart: { ...evidence.prestart,sdkAbsent: false } },
    { prestart: { ...evidence.prestart,observedAt: new Date(start-3_600_000).toISOString() } },
    { network: { ...evidence.network,metadata: "inconclusive" } },{ selectedProvider: undefined },
    { selectedProvider: { ...evidence.selectedProvider,approvalId: "other" } }
  ]) expect(() => validate({ ...evidence,...patch })).toThrow();
});
