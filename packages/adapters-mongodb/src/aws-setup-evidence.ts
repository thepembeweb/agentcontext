import { awsVerificationSession } from "@agentcontext/credential-management";
import { awsLambdaId } from "@agentcontext/domain";
import type { AwsOnboardingEvidence, AwsSetupView } from "@agentcontext/contracts";
import { fail } from "./errors";

/** Validate the worker projection again at the transactional boundary, including partial observations. */
export function verifiedSetupTargets(setup: AwsSetupView, attemptId: string, evidence: AwsOnboardingEvidence, now: number) {
  const seen = new Set<string>(), identity = evidence.identity, success = evidence.finding === "verified";
  const expectedSession = awsVerificationSession(attemptId);
  if (identity && (identity.accountId !== setup.accountId ||
      identity.assumedRoleArn !== `arn:aws:sts::${setup.accountId}:assumed-role/${setup.expectedRoleName}/${expectedSession}`)) fail("invalid_record");
  if (evidence.regions.length || success) {
    if (!identity?.missingExternalIdDenied || !identity.incorrectExternalIdDenied) fail("invalid_record");
  }
  if (success && (!identity || Date.parse(identity.expiresAt) <= now || evidence.regions.length !== setup.enabledRegions.length)) fail("invalid_record");
  return evidence.regions.flatMap(region => {
    if (!setup.enabledRegions.includes(region.region) || seen.has(region.region)) fail("invalid_record");
    seen.add(region.region);
    const required = ["lambda:inventory","lambda:configuration","cloudwatch:metrics",...(setup.logFunctions.length ? ["cloudwatch:logs"] : [])];
    if (new Set(region.probes.map(p => p.capability)).size !== region.probes.length ||
        region.probes.some(p => !required.includes(p.capability)) ||
        new Set(region.resources.map(r => r.name)).size !== region.resources.length ||
        region.metricsWithData.some(arn => !region.resources.some(r => r.providerResourceId === arn && r.capabilities.includes("cloudwatch:metrics")))) fail("invalid_record");
    if (success && (region.discovery !== "complete" || !region.resources.length ||
        required.some(cap => !region.probes.some(p => p.capability === cap && p.finding === "verified")) ||
        setup.logFunctions.some(name => !region.resources.some(r => r.name === name && r.capabilities.includes("cloudwatch:logs"))))) fail("invalid_record");
    return region.resources.flatMap(r => {
      if (r.region !== region.region || r.accountId !== setup.accountId || r.connectorId !== setup.id ||
          r.inventoryRevision !== setup.accessRevision || r.providerResourceId !== awsLambdaId(setup.accountId,r.region,r.name) ||
          (r.capabilities.includes("cloudwatch:logs") && !setup.logFunctions.includes(r.name)) ||
          (success && !required.slice(0,3).every(c => r.capabilities.some(cap => cap === c)))) fail("invalid_record");
      return r.capabilities.map(capability => ({ providerResourceId: r.providerResourceId,region: r.region,capability }));
    });
  });
}
