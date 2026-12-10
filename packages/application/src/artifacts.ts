import { artifactLimits, canonicalJson, reportFormats, safeContent, sha256, type Artifact, type ArtifactScope, type ArtifactSource, type ReportFormat, type ReportDownload, type AuditEvent,
  type ArtifactVersion, type ModelJson, type ModelJsonObject, type StoredArtifactVersion } from "@agentcontext/domain";
import type { ArtifactRepository, ArtifactRow, ArtifactStorage, AuthorisationService, AuthorisationWriteProof, Clock } from "@agentcontext/ports";
import type { AuditInput, AuditService } from "./audit";
import { PlatformConflictError, PlatformNotFoundError, type RequestActor } from "./workspaces";

export interface ArtifactCandidate {
  content: ModelJson; provenance: ModelJsonObject; mode: ArtifactVersion["mode"]; completeness: string; current(): boolean;
}
export interface ArtifactSources {
  capture(actor: RequestActor, ws: string, source: ArtifactSource, current: () => boolean): Promise<ArtifactCandidate>;
  guard(actor: RequestActor, ws: string, version: StoredArtifactVersion, current: () => boolean): Promise<() => boolean>;
}
type Dependencies = {
  serializeReport(exact: unknown, format: ReportFormat): ReportDownload;
  auditDisclosure(event: AuditEvent, current: Guard, version: ArtifactVersion): Promise<boolean>;
  repo: ArtifactRepository; storage: ArtifactStorage; sources: ArtifactSources;
  generation: number; current(): boolean; clock: Clock; audit: AuditService;
} & ({ iam: AuthorisationService; proofCurrent(proof: AuthorisationWriteProof): boolean } |
  { authorize(actor: RequestActor, ws: string, id: string | undefined, manage: boolean): Promise<Guard> });
const unavailable = () => new PlatformNotFoundError("Artifact unavailable");
const conflict = () => new PlatformConflictError("Artifact changed, archived or capacity reached");
const publicVersion = ({ source: _s, provenance: _p, fingerprint: _f, storageRef: _r, ...v }: StoredArtifactVersion) => v;
const fingerprint = (id: string, digest: string, provenance: ModelJsonObject) => sha256(canonicalJson([id, digest, provenance]));
const artifactId = async (scope: ArtifactScope, source: ArtifactSource) => "artifact-" + await sha256(canonicalJson([{ ...scope }, source]));
type Guard = () => boolean;

export class ArtifactService {
  constructor(private readonly d: Dependencies) {}
  private scope(actor: RequestActor, workspaceId: string): ArtifactScope {
    return { organisationId: actor.organisationId, ownerId: actor.principalId, workspaceId, generation: this.d.generation };
  }
  private diagnostic(actor: RequestActor, ws: string, action: "artifact:deny" | "artifact:storage") {
    if (this.d.current()) void this.d.audit.record({ organisationId: actor.organisationId, actorId: actor.principalId, workspaceId: ws,
      requestId: actor.requestId, resourceType: "artifact", resourceId: null, action,
      outcome: action === "artifact:deny" ? "denied" : "failure" }).catch(() => {});
    return unavailable();
  }
  private async access(actor: RequestActor, workspaceId: string, id: string | undefined, session: Guard, manage = false) {
    const deps = this.d;
    const resource = id && { type: "artifact" as const, workspaceId, id };
    const actions = manage ? ["artifact:read","artifact:manage"] as const : ["artifact:read"] as const;
    const proof = "authorize" in deps ? await deps.authorize(actor,workspaceId,id,manage) : await Promise.all(actions.map(action =>
      deps.iam.evaluateWithValidity({ ...actor, workspaceId, ...(resource && { resource }), action })))
      .then(proofs => () => proofs.every(p => p.decision.allowed && deps.proofCurrent(p)));
    const current = () => session() && deps.current() && proof();
    if (!current()) throw this.diagnostic(actor, workspaceId, "artifact:deny");
    return current;
  }
  private owned(actor: RequestActor, ws: string, id: string) {
    const row = this.d.repo.get(id), a = row?.artifact;
    if (!row || !a || !this.d.current() || a.organisationId !== actor.organisationId || a.workspaceId !== ws ||
        a.ownerId !== actor.principalId || a.generation !== this.d.generation) throw this.diagnostic(actor, ws, "artifact:deny");
    return row;
  }
  private event(actor: RequestActor, a: Artifact, action: AuditInput["action"], v: StoredArtifactVersion) {
    const sourceId = v.source.kind === "lambda-investigation" ? v.source.executionId : String(v.provenance.reportId);
    return this.d.audit.createEvent({ organisationId: a.organisationId, workspaceId: a.workspaceId, actorId: actor.principalId,
      requestId: actor.requestId, resourceType: "artifact", resourceId: a.id, action, outcome: "success",
      metadata: { revisionId: String(v.version), correlationId: sourceId.length <= 128 ? sourceId : v.fingerprint } });
  }
  async capture(actor: RequestActor, ws: string, input: { source: ArtifactSource; idempotencyKey: string; generation: number }, session: Guard) {
    const scope = this.scope(actor, ws), source = structuredClone(input.source);
    if (input.generation !== scope.generation || !session() || !this.d.current()) throw this.diagnostic(actor, ws, "artifact:deny");
    const id = await artifactId(scope, source);
    const access = await this.access(actor, ws, id, session, true);
    const candidate = await this.d.sources.capture(actor, ws, source, access).catch(() => { throw this.diagnostic(actor, ws, "artifact:deny"); });
    const current = () => access() && candidate.current();
    if (!current() || !safeContent(candidate.content, artifactLimits.contentBytes) ||
        !safeContent(candidate.provenance, artifactLimits.provenanceBytes)) throw this.diagnostic(actor, ws, "artifact:deny");
    const text = canonicalJson(candidate.content), digest = await sha256(text);
    const hash = await fingerprint(id, digest, candidate.provenance);
    const key = { id: await sha256(canonicalJson([{ ...scope }, input.idempotencyKey])), fingerprint: hash };
    for (;;) {
      if (!current()) throw this.diagnostic(actor, ws, "artifact:deny");
      const row = this.d.repo.get(id), prior = row?.artifact;
      if (prior?.status === "archived") throw conflict();
      const existing = row?.versions.find(v => v.fingerprint === hash);
      const number = existing?.version ?? (prior?.latestVersion ?? 0) + 1, at = this.d.clock.now().toISOString();
      const version: StoredArtifactVersion = existing ?? { artifactId: id, version: number, parentVersion: prior?.latestVersion ?? null,
        createdBy: actor.principalId, createdAt: at, schema: source.kind, schemaVersion: 1, source, provenance: candidate.provenance,
        completeness: candidate.completeness, mode: candidate.mode, size: new TextEncoder().encode(text).length, digest,
        storageRef: id + "/" + number, fingerprint: hash };
      const artifact: Artifact = prior && existing ? prior : { ...scope, id, kind: source.kind, status: "active",
        title: source.kind === "lambda-investigation" ? "Lambda Insights investigation" : "Lambda Scout " + source.cadence + " summary",
        revision: (prior?.revision ?? 0) + 1, latestVersion: number, createdAt: prior?.createdAt ?? at, updatedAt: at };
      const storageFailure = () => { throw this.diagnostic(actor, ws, "artifact:storage"); };
      const retained = existing ? await this.d.storage.read(existing).catch(storageFailure) : null;
      if (existing && (retained?.status !== "available" || retained.text !== text)) throw this.diagnostic(actor, ws, "artifact:storage");
      const events = (prior ? [] : [this.event(actor, artifact, "artifact:create", version)])
        .concat(this.event(actor, artifact, existing ? "artifact:duplicate" : "artifact:version", version));
      const saved = await this.d.repo.commit({ artifact, expected: prior?.revision ?? 0, key, events,
        current: () => current() && (!existing || (retained?.status === "available" && retained.current())),
        ...(!existing && { version, publish: await this.d.storage.prepare(version, text).catch(storageFailure) }) }).catch(storageFailure);
      if (saved === "stale") continue;
      if (saved === "integrity") throw this.diagnostic(actor, ws, "artifact:storage");
      if (saved === "unavailable" || !current()) throw this.diagnostic(actor, ws, "artifact:deny");
      if (saved !== "committed") throw conflict();
      return { data: { artifactId: id, version: number }, current };
    }
  }
  private async eligible(actor: RequestActor, a: Artifact, v: StoredArtifactVersion, access: Guard) {
    const ws = a.workspaceId;
    if (!access()) throw this.diagnostic(actor, ws, "artifact:deny");
    if (v.artifactId !== a.id || v.schema !== a.kind || v.source.kind !== a.kind ||
        await artifactId(this.scope(actor, ws), v.source) !== a.id || v.fingerprint !== await fingerprint(a.id, v.digest, v.provenance))
      throw this.diagnostic(actor, ws, "artifact:storage");
    const proof = await this.d.sources.guard(actor, ws, v, access).catch(() => { throw this.diagnostic(actor, ws, "artifact:deny"); });
    const blob = await this.d.storage.read(v).catch(() => { throw this.diagnostic(actor, ws, "artifact:storage"); });
    if (blob.status !== "available") throw this.diagnostic(actor, ws, "artifact:storage");
    const fresh = "authorize" in this.d ? await this.d.sources.guard(actor,ws,v,access) : proof;
    const current = () => access() && proof() && fresh() && blob.current();
    if (!current()) throw this.diagnostic(actor, ws, "artifact:deny");
    return { data: { kind: a.kind, version: publicVersion(v), provenance: v.provenance, content: JSON.parse(blob.text) as ModelJson }, current };
  }
  async exact(actor: RequestActor, ws: string, id: string, number: number, session: Guard) {
    const row = this.owned(actor, ws, id), v = row.versions.find(v => v.version === number);
    if (!v) throw unavailable();
    return this.eligible(actor, row.artifact, v, await this.access(actor, ws, id, session));
  }
  async exportVersion(actor: RequestActor, ws: string, id: string, version: number, format: ReportFormat, generation: number, session: Guard) {
    if (generation !== this.d.generation || !reportFormats.includes(format)) throw unavailable();
    const read = await this.exact(actor, ws, id, version, session);
    if (!read.current()) throw this.diagnostic(actor, ws, "artifact:deny");
    let data: ReportDownload;
    try { data = this.d.serializeReport(read.data, format); }
    catch { throw this.diagnostic(actor, ws, "artifact:storage"); }
    const event = this.d.audit.createEvent({ organisationId: actor.organisationId, workspaceId: ws, actorId: actor.principalId,
      requestId: actor.requestId, action: "artifact:export", outcome: "success", resourceType: "artifact", resourceId: id,
      metadata: { revisionId: String(version), exportFormat: format, correlationId: await sha256(actor.requestId) } });
    const committed = await this.d.auditDisclosure(event, read.current, read.data.version).catch(() => false);
    if (!committed || !read.current()) throw unavailable();
    return { data, current: read.current };
  }
  private async eligibleVersions(actor: RequestActor, row: ArtifactRow, access: Guard, latestOnly: boolean) {
    const selected: StoredArtifactVersion[] = [], guards: Guard[] = [access];
    for (const v of [...row.versions].reverse()) {
      try {
        const read = await this.eligible(actor, row.artifact, v, access);
        selected.push(v);
        guards.push(read.current);
        if (latestOnly) break;
      } catch (err) { if (!(err instanceof PlatformNotFoundError)) throw err; }
    }
    const current = () => guards.every(check => check());
    if (!selected.length || !current()) throw unavailable();
    return { selected, current };
  }
  private async selection(actor: RequestActor, ws: string, id: string, session: Guard, latestOnly: boolean) {
    const row = this.owned(actor, ws, id), access = await this.access(actor, ws, id, session);
    const eligible = await this.eligibleVersions(actor, row, access, latestOnly);
    const current = () => this.d.repo.revision(id) === row.artifact.revision && eligible.current();
    if (!current()) throw unavailable();
    const latest = eligible.selected[0]!;
    return { artifact: { ...row.artifact, latestVersion: latest.version, latestEligibleCapture: latest.createdAt,
      latestEligibleMode: latest.mode, updatedAt: row.artifact.status === "active" ? latest.createdAt : row.artifact.updatedAt }, selected: eligible.selected, current };
  }
  async inspect(actor: RequestActor, ws: string, id: string, session: Guard) {
    const { artifact, current } = await this.selection(actor, ws, id, session, true);
    return { data: artifact, current };
  }
  async history(actor: RequestActor, ws: string, id: string, session: Guard) {
    const { selected, current } = await this.selection(actor, ws, id, session, false);
    return { data: selected.map(publicVersion), current };
  }
  async list(actor: RequestActor, ws: string, after: string | undefined, session: Guard) {
    const membership = await this.access(actor,ws,undefined,session);
    if (!membership()) throw this.diagnostic(actor, ws, "artifact:deny");
    const candidates = this.d.repo.list(this.scope(actor, ws)).sort((a,b) => a.id < b.id ? -1 : 1);
    const items: Awaited<ReturnType<ArtifactService["inspect"]>>["data"][] = [], guards = [membership];
    let next: string | null = null;
    for (const a of candidates) {
      if (after && a.id <= after) continue;
      try {
        const read = await this.inspect(actor, ws, a.id, membership);
        guards.push(read.current);
        if (items.length === artifactLimits.page) { next = items.at(-1)!.id; break; }
        items.push(read.data);
      } catch (err) { if (!(err instanceof PlatformNotFoundError)) throw err; }
    }
    const current = () => guards.every(f => f());
    if (!current()) throw unavailable();
    return { data: { items, next }, current };
  }
  async archive(actor: RequestActor, ws: string, id: string, revision: number, generation: number, session: Guard) {
    const row = this.owned(actor, ws, id), a = row.artifact;
    if (a.generation !== generation) throw unavailable();
    const access = await this.access(actor, ws, id, session, true);
    const { selected, current } = await this.eligibleVersions(actor, row, access, true);
    if (a.revision !== revision || a.status === "archived") throw conflict();
    const artifact = { ...a, revision: revision + 1, status: "archived" as const, updatedAt: this.d.clock.now().toISOString() };
    const saved = await this.d.repo.commit({ artifact, expected: revision, events: [this.event(actor, a, "artifact:archive", selected[0]!)], current });
    if (!current() || saved === "unavailable") throw this.diagnostic(actor, ws, "artifact:deny");
    if (saved !== "committed") throw conflict();
    return { data: { changed: true }, current };
  }
}
