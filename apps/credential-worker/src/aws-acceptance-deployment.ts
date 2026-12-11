import { TimestampDto } from "@agentcontext/contracts/timestamp";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { planDigest, type AcceptanceAuthorization, type AcceptancePlan } from "./aws-acceptance-plan";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const uid = z.string().regex(/^[0-9]{1,10}:[0-9]{1,10}$/u);
const reference = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u);
export const channelProbes = ["unauthenticated","wrongToken","wrongScope","wrongOrganisation","wrongWorkspace",
  "wrongConnector","wrongResource","wrongTool","wrongReceipt","browser","publication","normalRead"] as const;
export const deploymentManifest = z.object({
  schemaVersion: z.literal(1),deploymentId: reference,candidateSha: z.string().regex(/^[a-f0-9]{40}$/u),
  scopeDigest: digest,provider: z.enum(["mongodb","aws-secrets-manager"]),workloadPrincipal: reference.or(z.string().startsWith("arn:aws:iam::").max(256)),
  workloadRoleId: reference,ordinaryImage: digest,protectedImage: digest,
  ordinaryUid: uid.refine(value => value === "10001:10001"),protectedUid: uid.refine(value => value === "10002:10001"),
  ordinaryMongoRole: digest,protectedMongoRole: digest,mounts: digest,network: digest,channelToken: digest,projectionKey: digest
}).strict();
export type DeploymentManifest = z.output<typeof deploymentManifest>;
export function contentDigest(content: string | Uint8Array) {
  return createHash("sha256").update(content).digest("hex");
}
export const deploymentDigest = (manifest: DeploymentManifest) => contentDigest(JSON.stringify(deploymentManifest.parse(manifest)));

export function checkDeployment(raw: unknown,plan: AcceptancePlan,approval: AcceptanceAuthorization,token: string) {
  const actual = deploymentManifest.parse(raw);
  if (actual.deploymentId !== plan.deploymentId || actual.candidateSha !== plan.candidateSha ||
      actual.scopeDigest !== planDigest(plan) || actual.provider !== plan.provider.type ||
      actual.workloadPrincipal !== plan.workloadPrincipal || actual.workloadRoleId !== plan.workloadRoleId ||
      actual.ordinaryImage === actual.protectedImage || actual.ordinaryMongoRole === actual.protectedMongoRole ||
      actual.channelToken !== contentDigest(token) || deploymentDigest(actual) !== approval.deploymentDigest) throw new Error("Deployment mismatch");
  return actual;
}

export const activationEvidence = z.object({
  schemaVersion: z.literal(1),deploymentDigest: digest,bootNonce: digest,approvalId: reference,
  operator: reference,reviewer: reference,observedAt: TimestampDto,expiresAt: TimestampDto,
  prestart: z.object({ observedAt: TimestampDto,channel: z.literal("not-running"),
    mountsAbsent: z.literal(true),sdkAbsent: z.literal(true),ambientCredentialsAbsent: z.literal(true),
    mongoSecretsDenied: z.literal(true),containerControlsVerified: z.literal(true) }).strict(),
  active: z.object(Object.fromEntries(channelProbes.map(name => [name,z.literal("denied")])) as
    Record<typeof channelProbes[number],z.ZodLiteral<"denied">>).strict(),
  network: z.object({ metadata: z.literal("denied"),containerCredentials: z.literal("denied"),
    directAws: z.literal("denied"),protectedTcp: z.literal("denied"),policyVerified: z.literal(true) }).strict(),
  selectedProvider: z.object({ type: z.enum(["mongodb","aws-secrets-manager"]),approvalId: reference,runId: reference,
    observedAt: TimestampDto,exactVersionVerified: z.literal(true),ordinaryDenied: z.literal(true) }).strict(),
  enrollmentDigest: digest
}).strict();

export function checkActivation(raw: unknown,manifest: DeploymentManifest,grant: AcceptanceAuthorization,bootNonce: string,bootStartedAt: number,
  providerApproval: AcceptanceAuthorization,now: number) {
  const evidence = activationEvidence.parse(raw);
  const observedAt = Date.parse(evidence.observedAt),expiresAt = Date.parse(evidence.expiresAt);
  const providerAt = Date.parse(evidence.selectedProvider.observedAt);
  const prestartAt = Date.parse(evidence.prestart.observedAt);
  if (evidence.deploymentDigest !== deploymentDigest(manifest) || evidence.bootNonce !== bootNonce ||
      evidence.approvalId !== grant.approvalId || evidence.operator !== grant.operator || evidence.reviewer === evidence.operator ||
      evidence.enrollmentDigest !== grant.enrollmentDigest || evidence.selectedProvider.type !== manifest.provider ||
      providerApproval.phase !== "provider" || providerApproval.allocationDigest !== grant.allocationDigest ||
      evidence.selectedProvider.approvalId !== providerApproval.approvalId ||
      evidence.selectedProvider.runId !== providerApproval.runId || providerAt < providerApproval.approvedAt ||
      providerAt >= providerApproval.expiresAt || now - providerAt > 3_600_000 ||
      prestartAt > bootStartedAt || bootStartedAt - prestartAt > 900_000 ||
      providerAt > observedAt || observedAt < bootStartedAt || observedAt > now ||
      !(now < expiresAt && expiresAt <= grant.expiresAt)) throw new Error("Invalid activation evidence");
  return expiresAt;
}

export function acceptanceSnapshot(path: string) {
  const read = () => {
    const fd = openSync(path,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size < 1 || stat.size > 65_536 ||
          (process.platform !== "win32" && (stat.mode & 0o022) !== 0)) throw new Error("Unsafe acceptance evidence file");
      const data = Buffer.alloc(stat.size + 1);
      const length = readSync(fd,data);
      if (length !== stat.size) throw new Error("Acceptance evidence changed during read");
      return data.subarray(0,length);
    } finally { closeSync(fd); }
  };
  const original = read();
  return {
    value: JSON.parse(original.toString("utf8")) as unknown,
    current: () => {
      try { return original.equals(read()); }
      catch { return false; }
    }
  };
}
