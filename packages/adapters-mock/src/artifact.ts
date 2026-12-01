import { artifactLimits, safeContent, sha256, type Artifact, type ArtifactScope, type AuditEvent } from "@agentcontext/domain";
import type { ArtifactOutcome, ArtifactRepository, ArtifactRow, ArtifactStorage, ContentIdentity } from "@agentcontext/ports";

const sameScope = (a: ArtifactScope, b: ArtifactScope) => a.organisationId === b.organisationId &&
  a.workspaceId === b.workspaceId && a.ownerId === b.ownerId && a.generation === b.generation;
const validRef = (r: ContentIdentity) => /^artifact-[a-f0-9]{64}$/u.test(r.artifactId) &&
  Number.isSafeInteger(r.version) && r.version > 0 && r.version <= artifactLimits.versions && r.storageRef === r.artifactId + "/" + r.version;

export class InMemoryArtifactStorage implements ArtifactStorage {
  private readonly blobs = new Map<string, string>();
  private bytes = 0;
  constructor(private readonly generationCurrent: () => boolean) {}

  async prepare(ref: ContentIdentity, text: string): Promise<() => ArtifactOutcome> {
    const r = { ...ref };
    if (!validRef(r) || text.length > artifactLimits.contentBytes || r.size !== new TextEncoder().encode(text).length ||
        r.size > artifactLimits.contentBytes || await sha256(text) !== r.digest) return () => "integrity";
    try { if (!safeContent(JSON.parse(text), artifactLimits.contentBytes)) return () => "integrity"; }
    catch { return () => "integrity"; }
    return () => {
      if (!this.generationCurrent()) return "unavailable";
      if (this.blobs.has(r.storageRef)) return "conflict";
      if (this.bytes + r.size > artifactLimits.totalBytes) return "full";
      this.blobs.set(r.storageRef, text);
      this.bytes += r.size;
      return "committed";
    };
  }
  async read(r: ContentIdentity) {
    const text = this.blobs.get(r.storageRef);
    if (!this.generationCurrent() || !validRef(r) || text === undefined || new TextEncoder().encode(text).length !== r.size ||
        await sha256(text) !== r.digest) return null;
    const current = () => this.generationCurrent() && this.blobs.get(r.storageRef) === text;
    return current() ? { text, current } : null;
  }
}

export class InMemoryArtifactRepository implements ArtifactRepository {
  private readonly rows = new Map<string, ArtifactRow>();
  private readonly keys = new Map<string, string>();
  constructor(private readonly audited: (events: AuditEvent[], apply: () => boolean) => Promise<boolean>) {}
  get(id: string) { return structuredClone(this.rows.get(id) ?? null); }
  list(scope: ArtifactScope): Artifact[] {
    return [...this.rows.values()].map(r => r.artifact).filter(a => sameScope(a, scope)).map(a => ({ ...a }));
  }
  async commit(input: Parameters<ArtifactRepository["commit"]>[0]): Promise<ArtifactOutcome> {
    const artifact = structuredClone(input.artifact), version = structuredClone(input.version);
    const key = input.key && { ...input.key };
    let outcome: ArtifactOutcome = "unavailable";
    const ok = await this.audited(input.events, () => {
      if (!input.current()) return false;
      const row = this.rows.get(artifact.id), prior = row?.artifact;
      const known = key && this.keys.get(key.id);
      if (known && known !== key?.fingerprint) { outcome = "conflict"; return false; }
      if ((prior?.revision ?? 0) !== input.expected) { outcome = "stale"; return false; }
      if ((key && !known && this.keys.size >= artifactLimits.keys) || (!row && this.rows.size >= artifactLimits.artifacts) ||
          (version && version.version > artifactLimits.versions)) { outcome = "full"; return false; }
      if (prior && (!sameScope(prior, artifact) || prior.kind !== artifact.kind || prior.createdAt !== artifact.createdAt ||
          prior.title !== artifact.title || prior.status === "archived")) { outcome = "conflict"; return false; }
      const versions = row?.versions ?? [];
      if (version) {
        if (version.version !== versions.length + 1 || version.artifactId !== artifact.id ||
            version.parentVersion !== (prior?.latestVersion ?? null) || artifact.latestVersion !== version.version ||
            artifact.revision !== input.expected + 1 || artifact.status !== "active" || !input.publish ||
            versions.some(v => v.fingerprint === version.fingerprint)) { outcome = "conflict"; return false; }
      } else if (!prior || artifact.latestVersion !== prior.latestVersion ||
          (artifact.status === "archived" ? artifact.revision !== prior.revision + 1 : JSON.stringify(artifact) !== JSON.stringify(prior))) {
        outcome = "conflict"; return false;
      }
      // Preallocate everything that can fail before publishing bytes, version pointer, key and validated audits.
      const next = { artifact, versions: version ? [...versions, version] : versions };
      if (!input.current()) return false;
      if (version && (outcome = input.publish!()) !== "committed") return false;
      this.rows.set(artifact.id, next);
      if (key) this.keys.set(key.id, key.fingerprint);
      return true;
    });
    return ok ? "committed" : outcome;
  }
}
