import type { AuditEvent, ConnectorGrant, CredentialAuthority } from "@agentcontext/domain";
import type { Clock } from "./index";

export type ConnectorGovernanceMutation =
  | { kind: "create"; grant: Omit<ConnectorGrant, "createdAt" | "revokedAt" | "revision"> }
  | { kind: "revoke"; grantId: string }
  | { kind: "retire"; version: number };

export interface ConnectorGovernanceDirectory {
  credential(workspaceId: string, connectorId: string): Promise<CredentialAuthority | null>;
  grants(connectorId: string): readonly ConnectorGrant[];
  /** Includes credential, share, membership, policy and grant mutations. */
  stamp(): number;
  revision(connectorId: string): number;
  revoked(connectorId: string, version: number): boolean;
  commit(connectorId: string, expected: number, change: ConnectorGovernanceMutation,
    event: AuditEvent, clock: Clock, current: (at: number) => boolean): Promise<boolean>;
}
