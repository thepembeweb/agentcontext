import { awsLambdaId, awsReadCapabilities, type AwsConfiguration, type AwsProbe, type AwsReason, type AwsResource } from "@agentcontext/domain";
import type { AwsConnectionIdentity, AwsProviderResult, AwsRegionalObservation, AwsVerificationProvider, Clock } from "@agentcontext/ports";
import type { ModelDeadline } from "./model-deadline";
import type { ExecutionDecoder } from "./execution-service";

const probeReasons: Record<AwsProbe["outcome"], AwsReason> = {
  verified: "VERIFIED", unavailable: "UNAVAILABLE", insufficient_permissions: "INSUFFICIENT_PERMISSIONS",
  retryable: "PROPAGATION_DELAY", unsupported: "UNSUPPORTED_CAPABILITY", unverified: "UNVERIFIED"
};

export interface AwsVerificationDependencies {
  provider: AwsVerificationProvider;
  clock: Clock;
  identityResult: ExecutionDecoder<AwsProviderResult<AwsConnectionIdentity>>;
  regionalResult: ExecutionDecoder<AwsProviderResult<AwsRegionalObservation>>;
}
export async function verifyAws(config: AwsConfiguration, deps: AwsVerificationDependencies, check: () => void, deadline: ModelDeadline) {
  const probes: AwsProbe[] = [], inventory: AwsResource[] = [];
  const result = (reason: AwsReason, expiresAt: number | null = null) => ({ reason, probes, inventory, expiresAt });
  const request = structuredClone(config);
  const identity = deps.identityResult.safeParse(await deadline.run(() => {
    check();
    return deps.provider.identity(request, deadline.signal);
  }));
  check();
  if (!identity.success) return result("INVALID_RESPONSE");
  if (!identity.data.ok) return result(identity.data.reason);
  const value = identity.data.value, expected = config.ownership, actual = value.ownership;
  if (value.partition !== config.partition) return result("UNSUPPORTED_PARTITION");
  if (value.accountId !== config.accountId) return result("WRONG_ACCOUNT");
  if (value.profile !== config.accessProfile) return result("WRONG_PROFILE");
  if (value.connectorId !== config.id || value.authentication !== config.authentication || actual.type !== expected.type ||
      actual.organisationId !== expected.organisationId || (expected.type === "workspace" &&
      (actual.type !== "workspace" || actual.workspaceId !== expected.workspaceId))) return result("WRONG_OWNER");
  if (value.roleArn !== config.expectedRoleArn) return result("WRONG_ROLE");
  if (config.authentication === "managed-role" && !value.externalIdAccepted) return result("EXTERNAL_ID_MISMATCH");
  if (config.authentication === "temporary-session" && value.expiresAt === null) return result("INVALID_RESPONSE");
  const expiresAt = config.authentication === "temporary-session" && value.expiresAt !== null ?
    Math.min(value.expiresAt, config.sessionExpiresAt ?? value.expiresAt) : value.expiresAt;
  const expired = () => expiresAt !== null && deps.clock.now().getTime() >= expiresAt;
  if (expired()) return result("EXPIRED", expiresAt);
  let requiredFailure: AwsReason | null = null;
  for (const region of config.enabledRegions) {
    const response = deps.regionalResult.safeParse(await deadline.run(() => {
      check();
      return deps.provider.inspectRegion(config.id, region, deadline.signal);
    }));
    check();
    if (expired()) return result("EXPIRED", expiresAt);
    if (!response.success) return result("INVALID_RESPONSE");
    if (!response.data.ok) return result(response.data.reason);
    const scan = response.data.value;
    if (scan.region !== region || scan.probes.length !== new Set(scan.probes.map(p => p.capability)).size) return result("INVALID_RESPONSE");
    const allowed = new Set<string>();
    for (const capability of awsReadCapabilities) {
      const probe = scan.probes.find(p => p.capability === capability);
      const outcome = probe?.outcome ?? "unverified", reason = probe?.reason ?? "UNVERIFIED";
      if (probeReasons[outcome] !== reason) return result("INVALID_RESPONSE");
      probes.push({ capability, region, outcome, reason, configurationRevision: config.configurationRevision,
        verifiedAt: deps.clock.now().toISOString() });
      if (outcome === "verified") allowed.add(capability);
      else if (capability !== "cloudwatch:logs") requiredFailure ??= reason;
    }
    const ids = new Set<string>();
    for (const r of scan.resources) {
      if (r.connectorId !== config.id || r.accountId !== config.accountId || r.region !== region ||
          r.providerResourceId !== awsLambdaId(r.accountId, region, r.name) || ids.has(r.providerResourceId)) return result("INVALID_RESPONSE");
      ids.add(r.providerResourceId);
      const capabilities = r.capabilities.filter(cap => allowed.has(cap));
      if (capabilities.length) inventory.push({ ...r, capabilities, provider: "aws", kind: "lambda-function", inventoryRevision: config.accessRevision + 1 });
    }
  }
  return result(expired() ? "EXPIRED" : requiredFailure ?? "VERIFIED", expiresAt);
}
