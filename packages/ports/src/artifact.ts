import type { Artifact, ArtifactScope, AuditEvent, StoredArtifactVersion } from "@agentcontext/domain";

export type ContentIdentity = Pick<StoredArtifactVersion, "artifactId" | "version" | "digest" | "size" | "storageRef">;
export type ArtifactOutcome = "committed" | "stale" | "conflict" | "full" | "unavailable" | "integrity";
/** Only a prepared, verified blob can enter the repository's synchronous publication boundary. */
export type PublishArtifactContent = (publishMetadata: () => boolean) => ArtifactOutcome;
export type ArtifactContentRead = { status: "available"; text: string; current(): boolean } | { status: "unavailable" | "integrity" };
export interface ArtifactStorage {
  prepare(ref: ContentIdentity, canonical: string): Promise<PublishArtifactContent>;
  read(ref: ContentIdentity, cancellation?: AbortSignal): Promise<ArtifactContentRead>;
}
export interface ArtifactRow { artifact: Artifact; versions: StoredArtifactVersion[] }
export interface ArtifactRepository {
  get(id: string): ArtifactRow | null;
  revision(id: string): number | undefined;
  list(scope: ArtifactScope): Artifact[];
  commit(input: { artifact: Artifact; expected: number; version?: StoredArtifactVersion;
    key?: { id: string; fingerprint: string }; events: AuditEvent[]; current(): boolean;
    publish?: PublishArtifactContent }): Promise<ArtifactOutcome>;
}
