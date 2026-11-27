import type { AuditEvent, AwsCapability, AwsConfiguration, AwsProbe, AwsReason, AwsRegion, AwsResourceScope } from "@agentcontext/domain";

export interface AwsConnectionIdentity {
  accountId: string;
  partition: string;
  profile: string;
  connectorId: string;
  ownership: AwsConfiguration["ownership"];
  authentication: AwsConfiguration["authentication"];
  roleArn: string | null;
  externalIdAccepted: boolean;
  expiresAt: number | null;
}
export type AwsProviderResult<T> = { ok: true; value: T } | { ok: false; reason: AwsReason };
export interface AwsRegionalObservation {
  region: AwsRegion;
  probes: readonly { capability: AwsCapability; outcome: AwsProbe["outcome"]; reason: AwsReason }[];
  resources: readonly (AwsResourceScope & { name: string; accountId: string; connectorId: string })[];
}
export interface AwsVerificationProvider {
  identity(configuration: AwsConfiguration, signal: AbortSignal): Promise<AwsProviderResult<AwsConnectionIdentity>>;
  inspectRegion(connectorId: string, region: AwsRegion, signal: AbortSignal): Promise<AwsProviderResult<AwsRegionalObservation>>;
}
export type AwsWriteFailure = "DUPLICATE_CONNECTOR" | "STALE_ACCESS_REVISION" | "PREVIOUS_GENERATION" | "STALE_AUTHORITY" |
  "REVISION_EXHAUSTED" | "INVALID_TRANSITION" | "EXPIRED_CONNECTION" | "VERIFICATION_TIMEOUT";
export interface AwsConnectorRepository {
  get(id: string): AwsConfiguration | null;
  list(organisationId: string): readonly AwsConfiguration[];
  revision(): number;
  /** Compare revisions, uniqueness, generation and current proof in the same turn as state and audit persistence. */
  save(record: AwsConfiguration, expected: number, current: (commitTime: number) => boolean, event: AuditEvent, deadlineMs?: number): AwsWriteFailure | null;
}
