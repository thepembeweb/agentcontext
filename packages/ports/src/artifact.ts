import type { Artifact, ArtifactScope, AuditEvent, StoredArtifactVersion } from "@agentcontext/domain";

export type ContentIdentity = Pick<StoredArtifactVersion, "artifactId" | "version" | "digest" | "size" | "storageRef">;
export type ArtifactOutcome = "committed" | "stale" | "conflict" | "full" | "unavailable" | "integrity";
/** Only a prepared, verified blob can enter the repository's synchronous publication boundary. */
export interface ArtifactStorage {
  prepare(ref: ContentIdentity, canonical: string): Promise<() => ArtifactOutcome>;
  read(ref: ContentIdentity): Promise<{ text: string; current(): boolean } | null>;
}
export interface ArtifactRow { artifact: Artifact; versions: StoredArtifactVersion[] }
export interface ArtifactRepository {
  get(id: string): ArtifactRow | null;
  list(scope: ArtifactScope): Artifact[];
  commit(input: { artifact: Artifact; expected: number; version?: StoredArtifactVersion;
    key?: { id: string; fingerprint: string }; events: AuditEvent[]; current(): boolean;
    publish?: () => ArtifactOutcome }): Promise<ArtifactOutcome>;
}
