import type { AuditEvent, ConnectorGrant, CredentialAuthority } from "@agentcontext/domain";
import type { Clock, ConnectorGovernanceDirectory, ConnectorGovernanceMutation } from "@agentcontext/ports";

export class InMemoryConnectorGovernance implements ConnectorGovernanceDirectory {
  private readonly records = new Map<string, Map<string, ConnectorGrant>>();
  private readonly revisions = new Map<string, number>();
  private readonly retired = new Map<string, { version: number; retiredAt: number }>();
  constructor(readonly credential: (workspaceId: string, connectorId: string) => Promise<CredentialAuthority | null>,
    readonly stamp: () => number, private readonly write: (event: AuditEvent, clock: Clock, apply: (at: number) => boolean) => Promise<boolean>) {}
  revision(id: string) { return this.revisions.get(id) ?? 0; }
  grants(id: string) { return structuredClone([...(this.records.get(id)?.values() ?? [])]); }
  revoked(id: string, version: number) { return version <= (this.retired.get(id)?.version ?? 0); }
  commit(id: string, expected: number, change: ConnectorGovernanceMutation, event: AuditEvent, clock: Clock, current: (at: number) => boolean) {
    const next = structuredClone(change);
    return this.write(event, clock, at => {
      if (!current(at) || this.revision(id) !== expected || !Number.isSafeInteger(expected + 1)) return false;
      if (next.kind === "retire") {
        if (this.revoked(id, next.version)) return false;
        this.retired.set(id, { version: next.version, retiredAt: at });
      }
      else {
        const rows = this.records.get(id) ?? new Map<string, ConnectorGrant>();
        if (next.kind === "create") {
          if (rows.has(next.grant.id) || rows.size >= 256 || at >= next.grant.expiresAt) return false;
          rows.set(next.grant.id, { ...next.grant, createdAt: at, revision: 1, revokedAt: null });
        } else {
          const previous = rows.get(next.grantId);
          if (!previous || previous.revokedAt !== null || at >= previous.expiresAt) return false;
          rows.set(previous.id, { ...previous, revokedAt: at, revision: previous.revision + 1 });
        }
        this.records.set(id, rows);
      }
      this.revisions.set(id, expected + 1);
      return true;
    });
  }
}
