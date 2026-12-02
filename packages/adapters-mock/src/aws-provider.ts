import { awsAccessProfile, awsLambdaId, awsReadCapabilities, awsRoleArn, type AwsCapability, type AwsConfiguration, type AwsRegion } from "@agentcontext/domain";
import { writeMigrationEntry } from "./migration-writes";
import type { MigrationUndo, AwsConnectionIdentity, AwsRegionalObservation, AwsVerificationProvider, Clock } from "@agentcontext/ports";

export const syntheticCheckoutResource = Object.freeze({ id: awsLambdaId("000000000000", "eu-west-1", "checkout"), region: "eu-west-1" as const });

export const syntheticLambdaNames: Record<AwsRegion, readonly string[]> = {
  "eu-west-1": ["checkout", "payments"], "us-east-1": ["order-processing", "notification"], "us-west-2": ["archive"]
};

type SyntheticAwsFault =
  | { stage: "identity"; kind: "wrong-account" | "wrong-role" | "external-id" | "expired" | "disconnected" | "propagation" | "malformed" }
  | { stage: "region"; region: AwsRegion; kind: "unsupported-region" }
  | { stage: "region"; region: AwsRegion; kind: "insufficient-permissions"; capability: AwsCapability }
  | { stage: "region"; region: AwsRegion; kind: "remove-resource"; name: string }
  | { stage: "region"; region: AwsRegion; kind: "remove-capability"; name: string; capability: AwsCapability };

/** Independent synthetic provider-side installation and inventory. Verification never provisions an account. */
export class SyntheticAwsProvider implements AwsVerificationProvider {
  private readonly installations = new Map<string, { identity: AwsConnectionIdentity; trustedExternalId: string | null }>();
  private readonly scripts = new Map<string, SyntheticAwsFault[]>();
  constructor(private readonly clock: Clock, private readonly accounts = ["000000000000", "000000000001", "111111111111"],
    private readonly verificationUnavailable?: () => boolean) {}

  /** Trusted one-shot observations for the next verification. This control is outside both HTTP transports. */
  script(connectorId: string, faults: readonly SyntheticAwsFault[]) {
    this.scripts.set(connectorId, structuredClone([...faults]));
  }
  private next(id: string, region?: AwsRegion) {
    const script = this.scripts.get(id), next = script?.[0];
    return next && (next.stage === "identity" ? region === undefined : region === next.region) ? script?.shift() : undefined;
  }

  provision(config: AwsConfiguration) {
    this.prepareInstallation(config)(() => {});
  }
  prepareInstallation(config: AwsConfiguration): (register: MigrationUndo) => void {
    const account = this.accounts.find(id => id === config.accountId);
    if (!account) return () => {};
    const identity: AwsConnectionIdentity = {
      accountId: account, partition: "aws", profile: awsAccessProfile, connectorId: config.id,
      ownership: structuredClone(config.ownership), authentication: config.authentication,
      roleArn: config.authentication === "temporary-session" ? null : awsRoleArn(account, config.id),
      externalIdAccepted: true, expiresAt: config.authentication === "temporary-session" ? this.clock.now().getTime() + 3_600_000 : null
    };
    const installation = { identity, trustedExternalId: config.externalId };
    return register => writeMigrationEntry(register,this.installations,config.id,installation);
  }
  async identity(config: AwsConfiguration, signal: AbortSignal): ReturnType<AwsVerificationProvider["identity"]> {
    signal.throwIfAborted();
    if (this.verificationUnavailable?.()) return {ok:false, reason:"DISCONNECTED"};
    const installation = this.installations.get(config.id);
    if (!installation) return { ok: false, reason: "DISCONNECTED" };
    const value = { ...structuredClone(installation.identity), externalIdAccepted: installation.trustedExternalId === config.externalId };
    const fault = this.next(config.id);
    if (fault?.stage === "identity") {
      switch (fault.kind) {
        case "wrong-account": value.accountId = value.accountId === "000000000000" ? "000000000001" : "000000000000"; break;
        case "wrong-role": value.roleArn = awsRoleArn(value.accountId, "different-role"); break;
        case "external-id": value.externalIdAccepted = false; break;
        case "expired": value.expiresAt = this.clock.now().getTime(); break;
        case "malformed": value.accountId = ""; break;
        case "disconnected": return { ok: false, reason: "DISCONNECTED" };
        case "propagation": return { ok: false, reason: "PROPAGATION_DELAY" };
      }
    }
    return { ok: true, value };
  }
  async inspectRegion(connectorId: string, region: AwsRegion, signal: AbortSignal): ReturnType<AwsVerificationProvider["inspectRegion"]> {
    signal.throwIfAborted();
    const installation = this.installations.get(connectorId);
    if (!installation) return { ok: false, reason: "DISCONNECTED" };
    const { accountId } = installation.identity;
    const value: AwsRegionalObservation = {
      region, probes: awsReadCapabilities.map(capability => ({ capability, outcome: "verified", reason: "VERIFIED" })),
      resources: syntheticLambdaNames[region].map((name, index) => ({
        connectorId, accountId, name, region, providerResourceId: awsLambdaId(accountId, region, name),
        capabilities: index === 0 ? awsReadCapabilities : ["lambda:inventory", "lambda:configuration"]
      }))
    };
    const fault = this.next(connectorId, region);
    if (fault?.stage === "region") {
      switch (fault.kind) {
        case "unsupported-region": return { ok: false, reason: "UNSUPPORTED_REGION" };
        case "insufficient-permissions":
          return { ok: true, value: { ...value, probes: value.probes.map(p => p.capability === fault.capability ?
            { ...p, outcome: "insufficient_permissions", reason: "INSUFFICIENT_PERMISSIONS" } : p) } };
        case "remove-resource": return { ok: true, value: { ...value, resources: value.resources.filter(r => r.name !== fault.name) } };
        case "remove-capability": return { ok: true, value: { ...value, resources: value.resources.map(r => r.name === fault.name ?
          { ...r, capabilities: r.capabilities.filter(cap => cap !== fault.capability) } : r) } };
      }
    }
    return { ok: true, value };
  }
}
