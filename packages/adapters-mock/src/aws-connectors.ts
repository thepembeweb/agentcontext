import { awsTransitions, awsVisibleResources, type AuditEvent, type AwsConfiguration } from "@agentcontext/domain";
import { writeMigrationEntry } from "./migration-writes";
import type { MigrationUndo, AwsConnectorRepository, AwsWriteFailure, Clock } from "@agentcontext/ports";
import type { SyntheticConnectorScope } from "./tool-connectors";

import { observedClock } from "./observed-clock";

export class InMemoryAwsConnectors implements AwsConnectorRepository {
  private version = 0;
  private readonly migrationLimits = new Map<string, AwsConfiguration["inventory"]>();
  activateMigration(records: AwsConfiguration[], register: MigrationUndo) {
    const prior = this.version;
    register(() => { this.version = prior; });
    for (const r of records) {
      if (!this.records.has(r.id) && r.ownership.type === "workspace") {
        writeMigrationEntry(register,this.migrationLimits,r.id,r.inventory);
      }
      for (const s of r.shares) {
        const history = this.shareRevisions.get(s.id) ?? [];
        if (history.at(-1)?.revision !== s.revision) writeMigrationEntry(register,this.shareRevisions,s.id,[...history,s]);
      }
      writeMigrationEntry(register,this.records,r.id,r);
      this.version++;
    }
  }
  private readonly records = new Map<string, AwsConfiguration>();
  private readonly shareRevisions = new Map<string, AwsConfiguration["shares"]>();
  readonly clock: Clock;
  constructor(clock: Clock, private readonly generationCurrent: () => boolean,
    private readonly audited: (event: AuditEvent, apply: () => AwsWriteFailure | null) => AwsWriteFailure | null,
    private readonly provision: (record: AwsConfiguration) => void, private readonly policyRevision: () => number) {
    this.clock = observedClock(clock);
  }

  private expire(now = this.clock.now().getTime()) {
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

  save(record: AwsConfiguration, expected: number, current: (now: number) => boolean, event: AuditEvent,
    deadlineMs?: number): AwsWriteFailure | null {
    const detached = structuredClone(record);
    const limit = this.migrationLimits.get(record.id);
    if (limit) detached.inventory = detached.inventory.flatMap(r => {
      const allowed = limit.find(t => t.providerResourceId === r.providerResourceId && t.region === r.region);
      const capabilities = r.capabilities.filter(cap => allowed?.capabilities.includes(cap));
      return capabilities.length ? [{ ...r, capabilities }] : [];
    });
    return this.audited(event, () => {
      if (!this.generationCurrent()) return "PREVIOUS_GENERATION";
      const previous = this.records.get(detached.id);
      if ((!previous && detached.status !== "pending_setup") || (previous && previous.status !== detached.status &&
          !awsTransitions[previous.status].includes(detached.status))) return "INVALID_TRANSITION";
      if (detached.status !== "disabled" && detached.ownership.type === "organisation" && [...this.records.values()].some(r =>
        r.id !== detached.id && r.status !== "disabled" && r.ownership.type === "organisation" &&
        r.ownership.organisationId === detached.ownership.organisationId && r.accountId === detached.accountId &&
        r.accessProfile === detached.accessProfile)) return "DUPLICATE_CONNECTOR";
      // Finish preparation before sampling the authority used by the synchronous commit.
      const now = this.clock.now().getTime();
      this.expire(now);
      if (!current(now)) return "STALE_AUTHORITY";
      if ((this.records.get(detached.id)?.accessRevision ?? 0) !== expected || detached.accessRevision !== expected + 1) return "STALE_ACCESS_REVISION";
      if (![detached.accessRevision, detached.configurationRevision, this.version + this.policyRevision() + 1].every(Number.isSafeInteger)) return "REVISION_EXHAUSTED";
      if (deadlineMs !== undefined && now >= deadlineMs) return "VERIFICATION_TIMEOUT";
      if (detached.status === "connected" && detached.sessionExpiresAt !== null && now >= detached.sessionExpiresAt) return "EXPIRED_CONNECTION";
      if (!previous || (previous.configurationRevision !== detached.configurationRevision && detached.authentication === "temporary-session")) {
        this.provision(structuredClone(detached));
      }
      for (const share of detached.shares) {
        const history = this.shareRevisions.get(share.id) ?? [];
        if (history.at(-1)?.revision !== share.revision) this.shareRevisions.set(share.id, [...history, share]);
      }
      this.records.set(detached.id, detached);
      this.version++;
      return null;
    });
  }
  scope(id: string): SyntheticConnectorScope | undefined {
    const r = this.get(id);
    if (!r) return undefined;
    const project = (row: AwsConfiguration["inventory"][number] | AwsConfiguration["shares"][number]["resources"][number]) =>
      ({ connectorId: id, providerResourceId: row.providerResourceId, capabilities: row.capabilities, regions: [row.region],
        ...("inventoryRevision" in row && { inventoryRevision: row.inventoryRevision }) });
    return { connector: { id, ownership: r.ownership, provider: "aws", status: r.status === "connected" ? "active" : "disabled" },
      connection: "synthetic", inventory: r.status === "connected" ? r.inventory.map(project) : [],
      shares: r.shares.map(s => ({ ...s, resources: awsVisibleResources(r, s.workspaceId).map(project) })) };
  }
}
