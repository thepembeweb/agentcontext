import type { AuditEvent, ConnectorGrant, CredentialAuthority } from "@agentcontext/domain";
import type { ConnectorGovernanceDirectory } from "@agentcontext/ports";

export class InMemoryConnectorGovernance implements ConnectorGovernanceDirectory {
  private readonly records = new Map<string, Map<string, ConnectorGrant>>();
  private readonly revisions = new Map<string, number>();
  private readonly retired = new Map<string, number>();
  constructor(readonly credential: (workspaceId: string, connectorId: string) => Promise<CredentialAuthority | null>,
    readonly stamp: () => number, private readonly write: (event: AuditEvent, apply: () => boolean) => Promise<boolean>) {}
  revision(id: string) { return this.revisions.get(id) ?? 0; }
  grants(id: string) { return structuredClone([...(this.records.get(id)?.values() ?? [])]); }
  revoked(id: string, version: number) { return version <= (this.retired.get(id) ?? 0); }
  commit(id: string, expected: number, change: ConnectorGrant | { revokeVersion: number }, event: AuditEvent, current: () => boolean) {
    const next = structuredClone(change);
    return this.write(event, () => {
      if (!current() || this.revision(id) !== expected || !Number.isSafeInteger(expected + 1)) return false;
      if ("revokeVersion" in next) this.retired.set(id, next.revokeVersion);
      else {
        const rows = this.records.get(id) ?? new Map<string, ConnectorGrant>();
        const previous = rows.get(next.id);
        if (previous ? previous.revokedAt !== null || next.revokedAt === null || next.revision !== previous.revision + 1
          : next.revision !== 1 || rows.size >= 256) return false;
        rows.set(next.id, next);
        this.records.set(id, rows);
      }
      this.revisions.set(id, expected + 1);
      return true;
    });
  }
}
