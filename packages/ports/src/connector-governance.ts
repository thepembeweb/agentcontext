import type { AuditEvent, ConnectorGrant, CredentialAuthority } from "@agentcontext/domain";

export interface ConnectorGovernanceDirectory {
  credential(workspaceId: string, connectorId: string): Promise<CredentialAuthority | null>;
  grants(connectorId: string): readonly ConnectorGrant[];
  /** Includes credential, share, membership, policy and grant mutations. */
  stamp(): number;
  revision(connectorId: string): number;
  revoked(connectorId: string, version: number): boolean;
  commit(connectorId: string, expected: number, change: ConnectorGrant | { revokeVersion: number },
    event: AuditEvent, current: () => boolean): Promise<boolean>;
}
