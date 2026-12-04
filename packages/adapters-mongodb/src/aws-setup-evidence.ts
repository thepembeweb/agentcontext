import { awsVerificationSession } from "@agentcontext/credential-management";
import { awsLambdaId } from "@agentcontext/domain";
import type { AwsOnboardingEvidence, AwsSetupView } from "@agentcontext/contracts";
import { fail } from "./errors";
import { fingerprint, type Row } from "./schema";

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
    if (new Set(region.metricsWithData).size !== region.metricsWithData.length ||
        new Set(region.probes.map(p => p.capability)).size !== region.probes.length ||
        region.probes.some(p => !required.includes(p.capability)) ||
        new Set(region.resources.map(r => r.name)).size !== region.resources.length ||
        region.metricsWithData.some(arn => !region.resources.some(r => r.providerResourceId === arn && r.capabilities.includes("cloudwatch:metrics")))) fail("invalid_record");
    if (success && (region.discovery !== "complete" || !region.resources.length ||
        required.some(cap => !region.probes.some(p => p.capability === cap && p.finding === "verified")) ||
        setup.logFunctions.some(name => !region.resources.some(r => r.name === name && r.capabilities.includes("cloudwatch:logs"))))) fail("invalid_record");
    return region.resources.flatMap(r => {
      if (r.region !== region.region || r.accountId !== setup.accountId || r.connectorId !== setup.id ||
          r.inventoryRevision !== setup.accessRevision || r.providerResourceId !== awsLambdaId(setup.accountId,r.region,r.name) ||
          r.capabilities.some(capability => !required.includes(capability)) ||
          (r.capabilities.includes("cloudwatch:logs") && !setup.logFunctions.includes(r.name)) ||
          (success && !required.slice(0,3).every(c => r.capabilities.some(cap => cap === c)))) fail("invalid_record");
      return r.capabilities.map(capability => ({ providerResourceId: r.providerResourceId,region: r.region,capability }));
    });
  });
}

/** Normalize only collections whose order carries no authority. The full identity and every finding stay in the receipt. */
export function observationDigest(evidence: AwsOnboardingEvidence) {
  const compare = (left: string,right: string) => left < right ? -1 : left > right ? 1 : 0;
  const sortedRegions = [...evidence.regions].sort((a,b) => compare(a.region,b.region));
  return fingerprint({ ...evidence,regions: sortedRegions.map(region => ({
    ...region,probes: [...region.probes].sort((a,b) => compare(a.capability,b.capability)),
    resources: [...region.resources].sort((a,b) => compare(a.providerResourceId,b.providerResourceId)).map(resource =>
      ({ ...resource,capabilities: [...resource.capabilities].sort() })),
    metricsWithData: [...region.metricsWithData].sort()
  })) });
}

/** Only call with an authority-fenced setup, its current receipt and the validated pending operation. */
export function reconciledAwsEligibility(setup: AwsSetupView, attempt: NonNullable<Row<"iam_receipts">["awsVerification"]>["attempt"],
  op: Row<"connector_credential_operations">, proof: string | null) {
  const recorded = op.setupVerification;
  if (!recorded || !proof || recorded.observationProof !== proof || attempt.state !== "verified" || attempt.evidence?.finding !== "verified" || !attempt.completedAt ||
      recorded.attemptId !== attempt.id || recorded.configurationRevision !== attempt.configurationRevision ||
      recorded.accessRevision !== attempt.accessRevision) return null;
  const completed = Date.parse(attempt.completedAt), started = Date.parse(attempt.startedAt);
  if (completed < started || completed >= Date.parse(attempt.deadline) || attempt.evidence.regions.some(region =>
    Date.parse(region.observedAt) < started || Date.parse(region.observedAt) > completed)) fail("invalid_record");
  // An ambiguous terminal commit cannot grant access. Only the worker that received its timely acknowledgement can publish it.
  const acknowledgedAt = recorded.acknowledgedAt;
  const confirmationAdmittedAt = recorded.confirmationAdmittedAt ?? acknowledgedAt;
  if (acknowledgedAt === undefined || confirmationAdmittedAt === undefined || acknowledgedAt < completed ||
      acknowledgedAt >= Date.parse(attempt.deadline) || confirmationAdmittedAt < acknowledgedAt ||
      confirmationAdmittedAt >= Date.parse(attempt.deadline) || !attempt.evidence.identity ||
      confirmationAdmittedAt >= Date.parse(attempt.evidence.identity.expiresAt)) return null;
  // Session validity is evaluated at settlement. Historical observations never return a reusable STS session.
  const targets = verifiedSetupTargets(setup,attempt.id,attempt.evidence,completed);
  const keys = (rows: typeof recorded.targets) => rows.map(row => JSON.stringify([row.providerResourceId,row.region,row.capability])).sort();
  const expected = keys(targets), actual = keys(recorded.targets);
  if (!expected.length || actual.length !== expected.length || new Set(expected).size !== expected.length ||
      expected.some((key,index) => key !== actual[index])) return null;
  return { attemptId: attempt.id, credentialVersion: attempt.credentialVersion, authorityRevision: attempt.authorityRevision,
    configurationRevision: attempt.configurationRevision, accessRevision: attempt.accessRevision, targets };
}
