import { awsTransitions, awsVisibleResources, type AuditEvent, type AwsConfiguration } from "@agentcontext/domain";
import type { AwsConnectorRepository, Clock } from "@agentcontext/ports";
import type { SyntheticConnectorScope } from "./tool-connectors";

export class InMemoryAwsConnectors implements AwsConnectorRepository {
  private version = 0;
  private readonly records = new Map<string, AwsConfiguration>();
  private readonly shareRevisions = new Map<string, AwsConfiguration["shares"]>();
  constructor(private readonly clock: Clock, private readonly generationCurrent: () => boolean,
    private readonly audited: (event: AuditEvent, apply: () => void) => void,
    private readonly provision: (record: AwsConfiguration) => void, private readonly policyRevision: () => number) {}

  private expire() {
    const now = this.clock.now().getTime();
    if (!Number.isFinite(now)) throw new Error("Invalid connector clock");
    const expired = [...this.records.values()].filter(r => r.status === "connected" && r.sessionExpiresAt !== null && now >= r.sessionExpiresAt);
    if (expired.length && (!Number.isSafeInteger(this.version + this.policyRevision() + expired.length) ||
        expired.some(r => !Number.isSafeInteger(r.accessRevision + 1)))) {
      throw new Error("Connector revision exhausted");
    }
    for (const r of expired) {
      this.records.set(r.id, { ...r, status: "disconnected", verificationReason: "EXPIRED",
        updatedAt: new Date(now).toISOString(), accessRevision: r.accessRevision + 1 });
      this.version++;
    }
  }
  revision() {
    if (!this.generationCurrent()) return -1;
    this.expire();
    const current = this.version + this.policyRevision();
    if (!Number.isSafeInteger(current)) throw new Error("Connector revision exhausted");
    return current;
  }
  get(id: string) {
    if (!this.generationCurrent()) return null;
    this.expire();
    return structuredClone(this.records.get(id) ?? null);
  }
  list(org: string) {
    if (!this.generationCurrent()) return [];
    this.expire();
    return structuredClone([...this.records.values()].filter(r => r.ownership.organisationId === org));
  }
  shareHistory(id: string) { return this.generationCurrent() ? structuredClone(this.shareRevisions.get(id) ?? []) : []; }

  save(record: AwsConfiguration, expected: number, current: () => boolean, event: AuditEvent): ReturnType<AwsConnectorRepository["save"]> {
    if (!this.generationCurrent()) return "PREVIOUS_GENERATION";
    this.expire();
    if (!current()) return "STALE_AUTHORITY";
    const previous = this.records.get(record.id);
    if ((previous?.accessRevision ?? 0) !== expected || record.accessRevision !== expected + 1) return "STALE_ACCESS_REVISION";
    if (![record.accessRevision, record.configurationRevision, this.version + this.policyRevision() + 1].every(Number.isSafeInteger)) return "REVISION_EXHAUSTED";
    if (record.status === "connected" && record.sessionExpiresAt !== null && this.clock.now().getTime() >= record.sessionExpiresAt) return "EXPIRED_CONNECTION";
    if ((!previous && record.status !== "pending_setup") ||
        (previous && previous.status !== record.status && !awsTransitions[previous.status].includes(record.status))) return "INVALID_TRANSITION";
    if (record.status !== "disabled" && record.ownership.type === "organisation" && [...this.records.values()].some(r =>
      r.id !== record.id && r.status !== "disabled" && r.ownership.type === "organisation" &&
      r.ownership.organisationId === record.ownership.organisationId && r.accountId === record.accountId &&
      r.accessProfile === record.accessProfile)) return "DUPLICATE_CONNECTOR";
    const detached = structuredClone(record);
    this.audited(event, () => {
      if (!previous || (previous.configurationRevision !== detached.configurationRevision && detached.authentication === "temporary-session")) {
        this.provision(structuredClone(detached));
      }
      for (const share of detached.shares) {
        const history = this.shareRevisions.get(share.id) ?? [];
        if (history.at(-1)?.revision !== share.revision) this.shareRevisions.set(share.id, [...history, share]);
      }
      this.records.set(detached.id, detached);
      this.version++;
    });
    return null;
  }
  scope(id: string): SyntheticConnectorScope | undefined {
    const r = this.get(id);
    if (!r) return undefined;
    const project = (row: AwsConfiguration["inventory"][number] | AwsConfiguration["shares"][number]["resources"][number]) =>
      ({ connectorId: id, providerResourceId: row.providerResourceId, capabilities: row.capabilities, regions: [row.region] });
    return { connector: { id, ownership: r.ownership, provider: "aws", status: r.status === "connected" ? "active" : "disabled" },
      connection: "synthetic", inventory: r.status === "connected" ? r.inventory.map(project) : [],
      shares: r.shares.map(s => ({ ...s, resources: awsVisibleResources(r, s.workspaceId).map(project) })) };
  }
}
