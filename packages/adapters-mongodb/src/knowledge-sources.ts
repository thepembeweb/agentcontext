import type { AuditEvent, Connector, ConnectorResource, IngestionJob, IngestionOutput, KnowledgeSource, SourceSnapshot } from "@agentcontext/domain";
import type { AuthorisationWriteProof as Proof, IngestionDirectory, IngestionTransactions, SourceDirectory, SourceSyncCommit, SourceTransactions } from "@agentcontext/ports";
import { IngestionOutputDto } from "@agentcontext/contracts";
import { retainedConfluenceSourceIsAuthentic,validateConfluenceSourceCommit,type ConfluenceSourceFence } from "./confluence-source-seal";
import { confluenceSourceProjection, type ConfluenceSourceProjection } from "@agentcontext/contracts/confluence-source";
import { IamState } from "./iam-state";
import { githubRepositoryInventory } from "@agentcontext/contracts/github-reads";
import type { z } from "zod";
import { KnowledgeRequest, KnowledgeRows, digestText, requireState, same } from "./knowledge-state";
import { fingerprint, type Row } from "./schema";
import { fail } from "./errors";
import { prepareFailure,type AdmittedStage } from "./ingestion-failure";
import { retainedGitHubSourceIsAuthentic,validateGitHubSourcePublication } from "./github-source-acquisition";

export type ManagedSourceFixture = { connector: Extract<Connector,{ workspaceId: null }>; installationId: string; expiresAt: number };
export type GitHubSourceProjections = ReadonlyMap<string,() => Promise<unknown>>;
type CanonicalGitHubSources = { inventory(connectorId: string): Promise<unknown>; verificationKey: string };
const unsupported = async (): Promise<never> => fail("not_found");

export class MongoKnowledgeSources implements SourceDirectory, SourceTransactions, IngestionDirectory, IngestionTransactions {
  readonly fixtures: readonly ManagedSourceFixture[];
  private stage: AdmittedStage | undefined;
  // The controlled host calls this only after IngestionService.access admits the original source and snapshots.
  async resumeProcessing(previous: IngestionJob,requestId: string,access: { source: KnowledgeSource; snapshots: readonly SourceSnapshot[]; proof: Proof }) {
    const priorDigest = fingerprint(previous);
    if (this.stage?.priorDigest === priorDigest && this.stage.requestId === requestId) return;
    const job = structuredClone(previous),sourceDigest = fingerprint(access.source),proof = { ...access.proof };
    requireState(job.status === "running" && access.source.id === job.sourceId && same(job.snapshotIds,access.snapshots.map(s => s.id)));
    const expected = await this.request.read(job.workspaceId,r => r.one("knowledge_jobs",{ id: job.id }));
    requireState(expected?.stageOperationId && same(expected.value,job));
    const origin = { jobId: job.id,sourceId: job.sourceId,attempt: job.attempt,stageRevision: expected.revision,
      stageOperationId: expected.stageOperationId,bindingVersion: expected.bindingVersion,priorDigest };
    const command = { ...origin,requestId };
    const result = await this.request.commit("job-resume",command,[],proof,"updated",async (r,c) => {
      const row = await r.one("knowledge_jobs",{ id: c.jobId,revision: c.stageRevision,stageOperationId: c.stageOperationId,bindingVersion: c.bindingVersion });
      const binding = await r.one("source_bindings",{ id: c.sourceId });
      requireState(row && fingerprint(row.value) === c.priorDigest && binding && fingerprint(binding.value) === sourceDigest);
      if (row.stageAuthorityUntil !== undefined && this.request.deadline < (row.stageAuthorityUntil ?? Infinity)) {
        const narrowed = await r.tx.collection("knowledge_jobs").updateOne({ ...r.scope,id: row.id,revision: row.revision,
          stageOperationId: c.stageOperationId },{ $set: { stageAuthorityUntil: this.request.deadline } });
        requireState(narrowed.matchedCount);
      }
    });
    requireState(result === "updated");
    const digest = fingerprint({ action: "job-resume",command,audit: [] });
    this.stage = { actor: this.request.actor,...command,admissionOperationId: this.request.receiptId("job-resume",digest) };
  }
  private readonly activations = new Map<string,Promise<{ fixture: ManagedSourceFixture; resources: ConnectorResource[] } | null>>();
  private readonly githubProjections = new Map<string,Promise<z.output<typeof githubRepositoryInventory>>>();
  private readonly confluenceOrigins = new Map<string, ConfluenceSourceProjection>();
  private readonly confluenceLookups = new Map<string, Promise<ConfluenceSourceProjection | null>>();
  constructor(readonly request: KnowledgeRequest, fixtures: readonly ManagedSourceFixture[],private readonly github?: GitHubSourceProjections,
    private readonly githubSealKeys?: ReadonlyMap<string,string>,private readonly canonicalGitHub?: CanonicalGitHubSources,
    private readonly confluence?: { key: string; fence: ConfluenceSourceFence; inventory(connectorId: string): Promise<unknown> }) {
    this.fixtures = structuredClone(fixtures);
  }
  async managed(ws: string, id: string) {
    if (ws !== this.request.scope.workspaceId) return null;
    let entry = this.activations.get(id);
    if (!entry) {
      entry = this.readManaged(ws,id);
      this.activations.set(id,entry);
    }
    const managed = await entry;
    return managed && this.request.clock.now().getTime() < managed.fixture.expiresAt ? structuredClone(managed) : null;
  }
  private async readManaged(ws: string,id: string) {
    const fixture = this.fixtures.find(f => f.connector.id === id && f.connector.ownership.organisationId === this.request.actor.organisationId &&
      f.connector.status === "active" && f.connector.credentialReference === null && this.request.clock.now().getTime() < f.expiresAt);
    if (!fixture) return null;
    const resources = await this.request.read(ws,async r => {
      const mode = await r.one("workspace_modes",{ status: "active",mode: "managed" });
      const activation = mode && await r.one("connector_activations",{ id,status: "active",mode: "managed",originId: fixture.installationId });
      const share = activation && await r.one("connector_shares",{ connectorId: id,status: "active" });
      if (!activation || !share) return null;
      return activation.resources.flatMap(({ member,capabilities }): ConnectorResource[] =>
        member.connectorId === id && member.region === null && member.provider === fixture.connector.provider && capabilities.includes("read") ?
          [{ id: fingerprint(member),connectorId: id,installationId: fixture.installationId,providerResourceId: member.providerResourceId,
            name: member.providerResourceId,kind: member.kind,capabilities: ["read"] }] : []);
    });
    if (!resources?.length) return null;
    this.request.narrow(fixture.expiresAt);
    return { fixture,resources };
  }
  async managesGitHub(ws: string,id: string) {
    if (ws !== this.request.actor.workspaceId) return false;
    if (this.github?.has(id)) return true;
    return !!this.canonicalGitHub && !!await this.request.read(ws,rows =>
      rows.one("connector_activations",{ id,githubEnrollment: { $exists: true } }));
  }
  async githubProjection(ws: string,id: string) {
    if (ws !== this.request.actor.workspaceId) return null;
    let projected = this.githubProjections.get(id);
    if (!projected) {
      const load = this.github?.get(id);
      if (!load && !(this.canonicalGitHub && await this.managesGitHub(ws,id))) return null;
      const inventory = load ? load() : this.canonicalGitHub!.inventory(id);
      projected = inventory.then(value => githubRepositoryInventory.parse(value));
      this.githubProjections.set(id,projected);
    }
    const result = await projected;
    requireState(result.connectorId === id && this.request.clock.now().getTime() < result.validUntil);
    this.request.narrow(result.validUntil);
    return result;
  }
  async managesConfluence(ws: string,id: string) {
    if (ws !== this.request.scope.workspaceId) return false;
    // The GitHub-only host has no Confluence authority identity or database grants.
    if (this.canonicalGitHub && !this.confluence) return false;
    return this.request.read(ws,async rows => !!await new IamState(rows.tx,rows.scope.organisationId).one("atlassian_connector_setups",
      { id, "data.product": "confluence", "data.ownership.workspaceId": ws }));
  }

  async confluenceProjection(ws: string,id: string) {
    const channel = this.confluence;
    if (!channel || ws !== this.request.scope.workspaceId) return null;
    let lookup = this.confluenceLookups.get(id);
    if (!lookup) {
      lookup = this.managesConfluence(ws,id).then(async managed => managed ? confluenceSourceProjection.parse(await channel.inventory(id)) : null);
      this.confluenceLookups.set(id,lookup);
      // Parallel snapshot checks share an observation. Later authority checks fetch a fresh projection.
      const clear = () => { this.confluenceLookups.delete(id); };
      void lookup.then(clear,clear);
    }
    const result = await lookup;
    if (!result) return null;
    requireState(result.binding.id === id && this.request.clock.now().getTime() < result.validUntil);
    this.request.narrow(result.validUntil);
    // Retain the first authority used by this request, even if later reads see a newer enrollment.
    if (!this.confluenceOrigins.has(id)) this.confluenceOrigins.set(id,result);
    return result;
  }

  async fenceConfluenceOrigins(rows: KnowledgeRows) {
    if (!this.confluence) return;
    for (const projection of this.confluenceOrigins.values()) {
      await this.confluence.fence(rows.tx,this.request.actor,projection);
    }
  }

  async findConnector(ws: string,id: string): Promise<Connector | null> {
    if (await this.managesConfluence(ws,id)) {
      const projection = await this.confluenceProjection(ws,id);
      if (!projection) return null;
      return { id,workspaceId: ws,ownership: { type: "workspace",organisationId: this.request.scope.organisationId,workspaceId: ws },
        provider: "confluence",name: "Confluence",configuration: { accountLabel: "Confluence" },status: "active",
        credentialReference: null,createdBy: projection.ownerId,createdAt: projection.issuedAt,updatedAt: projection.issuedAt };
    }
    const github = await this.githubProjection(ws,id);
    if (!github) return (await this.managed(ws,id))?.fixture.connector ?? null;
    const common = { id,provider: "github" as const,name: "GitHub",configuration: { accountLabel: "GitHub" },
      status: "active" as const,credentialReference: null,createdBy: github.createdBy,createdAt: github.issuedAt,updatedAt: github.issuedAt };
    const organisationId = this.request.actor.organisationId;
    return github.mode === "managed" ? { ...common,workspaceId: null,ownership: { type: "organisation",organisationId } }
      : { ...common,workspaceId: ws,ownership: { type: "workspace",organisationId,workspaceId: ws } };
  }
  async listConnectors(ws: string): Promise<Connector[]> {
    if (ws !== this.request.actor.workspaceId) return [];
    const activations = this.canonicalGitHub ? await this.request.read(ws,rows =>
      rows.list("connector_activations",{ status: "active",githubEnrollment: { $exists: true } },128)) : [];
    const confluence = this.confluence ? await this.request.read(ws,rows => new IamState(rows.tx,rows.scope.organisationId)
      .bounded("atlassian_connector_setups",{ "data.product": "confluence","data.progress": "operational","data.ownership.workspaceId": ws },128)) : [];
    const protectedIds = new Set([...(this.github?.keys() ?? []),...activations.map(row => row.id),...confluence.map(row => row.id)]);
    const ids = new Set([...this.fixtures.map(f => f.connector.id),...protectedIds]);
    const rows = await Promise.all([...ids].map(id => this.findConnector(ws,id).catch((error: unknown) => {
      if (protectedIds.has(id)) return null;
      throw error;
    })));
    return rows.filter(c => c !== null);
  }
  listOrganisationConnectors = unsupported;
  findConnectorInstallation = unsupported;
  listConnectorShares = unsupported;
  listConnectorResources(id: string) { return this.listSharedResources(this.request.actor.workspaceId,id); }
  async listSharedResources(ws: string,id: string): Promise<ConnectorResource[]> {
    if (await this.managesConfluence(ws,id)) {
      const projection = await this.confluenceProjection(ws,id);
      if (!projection) return [];
      const { selection,binding } = projection;
      const resources: { providerResourceId: string; kind: ConnectorResource["kind"] }[] = selection.kind === "spaces"
        ? selection.spaceIds.map(providerResourceId => ({ kind: "space",providerResourceId }))
        : [{ kind: selection.kind,providerResourceId: selection.kind === "page-tree" ? "tree:" + selection.pageId : selection.pageId }];
      return resources.map(resource => ({ ...resource,id: fingerprint([id,binding.enrollmentId,resource]),connectorId: id,
        installationId: binding.enrollmentId,name: resource.providerResourceId,capabilities: ["read"] }));
    }
    const github = await this.githubProjection(ws,id);
    if (!github) return (await this.managed(ws,id))?.resources ?? [];
    return github.repositories.map(repositoryId => {
      const providerResourceId = String(repositoryId),member = { connectorId: id,provider: "github",kind: "repository",providerResourceId,region: null };
      return { id: fingerprint(member),connectorId: id,installationId: github.originId,providerResourceId,name: providerResourceId,
        kind: "repository",capabilities: ["read"] };
    });
  }
  async requiresActiveConnectorForDerivedContent() { return true; }
  createConnector = unsupported;
  updateConnector = unsupported;
  createOrganisationConnector = unsupported;
  saveConnectorShare = unsupported;

  findSource(ws: string,id: string) { return this.request.read(ws,async r => (await r.one("source_bindings",{ id }))?.value ?? null); }
  listSources(ws: string) { return this.request.read(ws,async r => (await r.list("source_bindings",{})).map(row => row.value)); }
  private githubVerificationKey(connectorId: string) {
    return this.githubSealKeys?.get(connectorId) ?? this.canonicalGitHub?.verificationKey;
  }
  private async snapshotHistory(rows: KnowledgeRows,sourceId: string,source: KnowledgeSource | undefined) {
    const stored = await rows.list("knowledge_snapshots",{ "value.sourceId": sourceId });
    stored.sort((a,b) => a.ordinal-b.ordinal);
    const history: typeof stored = [];
    const versions = new Map<number,KnowledgeSource | undefined>();
    const origin = (await rows.one("source_binding_versions",{ id: sourceId,revision: 1 }))?.value;
    versions.set(1,origin);
    for (const row of stored) {
      if (row.confluenceAcquisition && row.githubAcquisition) continue;
      if (!versions.has(row.bindingVersion)) {
        const saved = await rows.one("source_binding_versions",{ id: sourceId,revision: row.bindingVersion });
        versions.set(row.bindingVersion,saved?.value);
      }
      const saved = versions.get(row.bindingVersion);
      if (!row.confluenceAcquisition &&
          !await retainedGitHubSourceIsAuthentic(rows,row,origin,saved,id => this.githubVerificationKey(id))) continue;
      if (!row.githubAcquisition &&
          !await retainedConfluenceSourceIsAuthentic(rows,row,source,saved,this.confluence?.key)) continue;
      history.push(row);
    }
    return { history,nextOrdinal: (stored.at(-1)?.ordinal ?? -1)+1 };
  }
  listSnapshots(ws: string,sourceId: string) {
    return this.request.read(ws,async rows => {
      const source = (await rows.one("source_bindings",{ id: sourceId }))?.value;
      const { history } = await this.snapshotHistory(rows,sourceId,source);
      return history.map(row => row.value);
    });
  }
  createSource(value: KnowledgeSource,audit: AuditEvent,proof: Proof) {
    return this.request.commit("source-create",value,[audit],proof,"created",async (r,v) => {
      requireState(v.createdBy === this.request.actor.principalId && !v.currentSnapshotIds.length);
      await r.insert("source_bindings",{ id: v.id,value: v });
      await r.insert("source_binding_versions",{ id: v.id,value: v });
    },{ id: value.id,value });
  }
  updateSource(previous: KnowledgeSource,updated: KnowledgeSource,audit: AuditEvent,proof: Proof) {
    return this.request.commit("source-update",{ previous,updated },[audit],proof,"updated",async (r,c) => {
      await this.advanceSource(r,c.previous,c.updated);
    });
  }
  private async advanceSource(r: KnowledgeRows,previous: KnowledgeSource,updated: KnowledgeSource,
    checkpoint?: Row<"source_bindings">["confluenceCheckpoint"]) {
    const row = await r.one("source_bindings",{ id: previous.id });
    requireState(row && same(previous,row.value) && updated.id === previous.id && updated.type === previous.type &&
      updated.createdBy === previous.createdBy && updated.createdAt === previous.createdAt);
    await r.replace("source_bindings",row.id,row.revision,{ value: updated,...(checkpoint && { confluenceCheckpoint: checkpoint }) });
    await r.insert("source_binding_versions",{ id: row.id,revision: row.revision+1,value: updated });
    return row.revision;
  }
  async commitSourceSync(input: SourceSyncCommit) {
    return this.request.commit("source-sync",input,[input.audit],input.proof,"updated",async (r,c) => {
      const { history,nextOrdinal } = await this.snapshotHistory(r,c.previous.id,c.previous);
      let ordinal = nextOrdinal;
      const ids = history.map(row => row.id);
      requireState(same(ids,c.expectedSnapshotIds));
      const githubAcquisition = await validateGitHubSourcePublication(r,this.request,c,history,id => this.githubVerificationKey(id));
      const confluenceAcquisition = await validateConfluenceSourceCommit(r,this.request,c,history,this.confluence);
      const version = await this.advanceSource(r,c.previous,c.updated,confluenceAcquisition?.checkpoint);
      for (const doc of c.documents) requireState(same((await r.one("knowledge_documents",{ id: doc.id }))?.value ?? null,doc));
      for (const note of c.notes) requireState(same((await r.one("knowledge_notes",{ id: note.id }))?.value ?? null,note));
      for (const snapshot of c.snapshots) {
        requireState(snapshot.sourceId === c.previous.id && digestText(snapshot.content) === snapshot.contentHash);
        await r.insert("knowledge_snapshots",{ id: snapshot.id,value: snapshot,bindingVersion: version,ordinal: ordinal++,
          ...(githubAcquisition && { githubAcquisition }), ...(confluenceAcquisition && { confluenceAcquisition: confluenceAcquisition.seal }) });
        ids.push(snapshot.id);
      }
      const known = new Set(ids);
      for (const membership of [c.updated.currentSnapshotIds,c.job?.snapshotIds ?? []])
        requireState(new Set(membership).size === membership.length && membership.every(id => known.has(id)));
      if (c.job) {
        requireState(c.job.sourceId === c.previous.id && c.job.attempt === 1);
        await r.insert("knowledge_jobs",{ id: c.job.id,value: c.job,bindingVersion: version,createdBy: c.audit.actorId,
          updatedBy: c.audit.actorId,updatedAt: c.audit.timestamp });
      }
    });
  }

  listJobs(ws: string) { return this.request.read(ws,async r => (await r.list("knowledge_jobs",{})).map(row => row.value)); }
  findJob(ws: string,id: string) { return this.request.read(ws,async r => (await r.one("knowledge_jobs",{ id }))?.value ?? null); }
  findJobSource(ws: string,id: string) {
    return this.request.read(ws,async r => {
      const job = await r.one("knowledge_jobs",{ id });
      return job && (await r.one("source_binding_versions",{ id: job.value.sourceId,revision: job.bindingVersion }))?.value || null;
    });
  }
  findOutput(ws: string,id: string) { return this.request.read(ws,r => ingestionOutput(r,id)); }
  async updateJob(previous: IngestionJob,updated: IngestionJob,source: KnowledgeSource,snapshots: readonly SourceSnapshot[],
    output: IngestionOutput | null,audit: AuditEvent,proof: Proof) {
    let stage: AdmittedStage | undefined;
    const result = await this.request.commit("job-update",{ previous,updated,source,snapshots,output,at: audit.timestamp,
      operationId: audit.id,requestId: audit.requestId },[audit],proof,"updated",async (r,c) => {
      const job = await r.one("knowledge_jobs",{ id: c.previous.id });
      requireState(job && same(job.value,c.previous) && c.updated.id === job.id && c.updated.sourceId === job.value.sourceId &&
        c.source.id === job.value.sourceId && same(c.updated.snapshotIds,job.value.snapshotIds) &&
        same(c.snapshots.map(s => s.id),job.value.snapshotIds) && same((await r.one("source_bindings",{ id: c.source.id }))?.value ?? null,c.source));
      if (c.updated.status === "running") stage = { actor: this.request.actor,jobId: job.id,sourceId: job.value.sourceId,
        attempt: c.updated.attempt,stageRevision: job.revision+1,stageOperationId: c.operationId,bindingVersion: job.bindingVersion,
        priorDigest: fingerprint(c.updated),requestId: c.requestId,admissionOperationId: c.operationId };
      const stageAuthorityUntil = this.request.deadline === Infinity ? null : this.request.deadline;
      await r.replace("knowledge_jobs",job.id,job.revision,{ ...job,value: c.updated,stageOperationId: c.operationId,stageAuthorityUntil,
        updatedBy: this.request.actor.principalId,updatedAt: c.at });
      if (c.output) {
        requireState(c.updated.status === "completed" && c.output.jobId === job.id && c.output.workspaceId === r.scope.workspaceId &&
          same(c.output.sources.map(s => s.snapshotId),job.value.snapshotIds) && c.output.claims.every(s => job.value.snapshotIds.includes(s.snapshotId)));
        const kinds = ["sources","claims","entities","contradictions","gaps","questions"] as const;
        for (const kind of kinds) for (const [ordinal,value] of c.output[kind].entries()) {
          await r.insert("knowledge_job_evidence",{ id: fingerprint([job.id,kind,ordinal]),jobId: job.id,kind,ordinal,value,
            bindingVersion: job.bindingVersion,createdBy: this.request.actor.principalId,createdAt: c.at });
        }
      }
    });
    if (result === "updated") this.stage = stage;
    return result;
  }
  prepareRunningFailure(previous: IngestionJob,updated: IngestionJob,audit: AuditEvent) {
    requireState(this.stage);
    requireState(Date.parse(audit.timestamp) <= this.request.clock.now().getTime());
    return prepareFailure(this.stage,previous,updated,audit);
  }
  failRunningJob(previous: IngestionJob,updated: IngestionJob,audit: AuditEvent) {
    return this.prepareRunningFailure(previous,updated,audit)(this.request.runtime);
  }
}
export async function ingestionOutput(r: KnowledgeRows,jobId: string) {
  const job = await r.one("knowledge_jobs",{ id: jobId,"value.status": "completed" });
  if (!job) return null;
  const parts = (await r.list("knowledge_job_evidence",{ jobId },24000)).sort((a,b) => a.ordinal-b.ordinal);
  const values = Object.fromEntries((["sources","claims","entities","contradictions","gaps","questions"] as const)
    .map(kind => [kind,parts.filter(p => p.kind === kind).map(p => p.value)]));
  return IngestionOutputDto.parse({ workspaceId: r.scope.workspaceId,jobId,...values });
}
