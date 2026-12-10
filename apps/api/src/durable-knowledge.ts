import { AuditService, AuthenticationError, CsrfError, EvaluationService, ExtractionFailure, extractIngestion, type extractSnapshot, IngestionService, KnowledgeFreshnessService, KnowledgeService,
  PlatformConflictError, PlatformNotFoundError, PolicyAuthorisationService, PublicationService, RefineryService, ResourceGrantService, RetrievalService, SourceService,
  type RequestActor } from "@agentcontext/application";
import { connectorValidity, sourceAuthentication, type ConnectorUse, type CredentialAuthority, type User,type RetrievalTier,type ChunkingProfile } from "@agentcontext/domain";
import { ProductionRanker } from "@agentcontext/application";
import { MongoRetrieval } from "@agentcontext/adapters-mongodb";
import type { EmbeddingProvider,RerankingProvider,RetrievalDistribution } from "@agentcontext/ports";
import { fingerprint, gitHubWorkspaceContentRevision, IamPlatform, IamState, KnowledgeRequest, MongoAuditEvents, MongoKnowledgeDocuments, MongoKnowledgeEvaluation, MongoKnowledgeSources,
  MongoConfluencePublicationReviews, MongoPublication, MongoRefinery, PersistenceError, type ManagedSourceFixture,
  type MongoInfrastructure, type SyntheticConfluenceReviewEntitlements } from "@agentcontext/adapters-mongodb";
import type { AccountRepository, Clock, IdGenerator } from "@agentcontext/ports";
import { confluenceSourceBatch, type ConfluenceSourceProjection } from "@agentcontext/contracts/confluence-source";
import type { ConfluenceSourceFence } from "@agentcontext/adapters-mongodb";
import { githubSourceBatch } from "@agentcontext/contracts/github-reads";
import { evaluatePermissionOperation,evaluationOperations, ingestionOperations, knowledgeOperations, publicationOperations, refineryOperations, retrievalOperations,
  sourceOperations, RequestError, type ActorAuthentication, type Handler, type Operation, type TransportRequest } from "@agentcontext/transport";

export type ProductionRetrievalOptions = { embedding: EmbeddingProvider; voyage: RerankingProvider; distribution: RetrievalDistribution;
  supportedEmbeddings?: readonly EmbeddingProvider[]; allowProfileMigration?: boolean;
  defaultTier: RetrievalTier; chunking?: ChunkingProfile; retryUncertain?: boolean };
type GitHubSourceChannel = {
  verificationKey: string;
  inventory(proof: { sessionToken: string },input: { workspaceId: string; connectorId: string },
    control: { deadline: number }): Promise<unknown>;
  snapshot(proof: { sessionToken: string; csrfToken: string },input: { workspaceId: string; connectorId: string; sourceId: string; sourceRevision: number },
    control: { deadline: number }): Promise<unknown>;
};
type ConfluenceSourceChannel = {
  verificationKey: string;
  fence: ConfluenceSourceFence;
  inventory(organisationId: string, workspaceId: string, proof: { sessionToken: string }, connectorId: string): Promise<unknown>;
  snapshot(organisationId: string, workspaceId: string, proof: { sessionToken: string; csrfToken: string },
    input: { sourceId: string; sourceRevision: number; connectorId: string; deadline: number }): Promise<unknown>;
};
export type ControlledKnowledgeOptions = { managedSources?: readonly ManagedSourceFixture[]; failIndex?: () => boolean;
  confluenceSources?: ConfluenceSourceChannel;
  syntheticConfluenceReviewEntitlements?: SyntheticConfluenceReviewEntitlements;
  githubSources?: readonly (GitHubSourceChannel & { connectorId: string })[];
  canonicalGitHubSources?: GitHubSourceChannel & { workspaceId: string };
  productionRetrieval?: ProductionRetrievalOptions; processSnapshot?: typeof extractSnapshot };
type Authenticator = (state: IamState,token: string,csrf?: string) => Promise<{ user: User; sessionId: string; deadline: number }>;
const missing = (): never => { throw new PlatformNotFoundError("Knowledge resource unavailable"); };

async function admit(runtime: MongoInfrastructure,org: string,ws: string,clock: Clock,authenticate: Authenticator,token: string,csrf?: string) {
  let rejected: unknown;
  try {
    return await runtime.transaction("knowledge-admit",async tx => {
      const state = new IamState(tx,org), platform = new IamPlatform(state);
      try {
        const identity = await authenticate(state,token,csrf);
        const workspace = await state.workspace(ws), organisation = await state.organisation();
        const mode = await state.one("workspace_modes",{ workspaceId: ws,status: "active" });
        if (!mode || !organisation || workspace?.type !== "knowledge" || workspace.status !== "active") missing();
        const grants = await platform.grants.listByWorkspace(ws);
        const memberships = await platform.memberships.listByWorkspace(ws);
        if (!memberships.some(m => m.userId === identity.user.id && m.status === "active")) missing();
        const now = clock.now().getTime();
        const actor = { organisationId: org,workspaceId: ws,principalId: identity.user.id,sessionId: identity.sessionId };
        const request = new KnowledgeRequest(runtime,actor,clock,await state.revision(),mode!.authorityRevision,mode!.dependencyRevision,
          identity.deadline,await gitHubWorkspaceContentRevision(tx,actor));
        // Batched application filters return decisions without individual deadlines. A request-wide
        // conservative bound also covers the independently authenticated reviewer's expiring grants.
        for (const grant of grants) if (grant.expiresAt && Date.parse(grant.expiresAt) > now) request.narrow(Date.parse(grant.expiresAt));
        return { request,grants,memberships,workspace: workspace!,organisation: organisation!,user: identity.user };
      } catch (error) { rejected = error; throw error; }
    });
  } catch (error) { throw rejected ?? error; }
}
type Admission = Awaited<ReturnType<typeof admit>>;

function compose(a: Admission,ids: IdGenerator,options: ControlledKnowledgeOptions,proof: { sessionToken: string; csrfToken: string }) {
  const { request,workspace,organisation } = a, { clock,actor,runtime } = request;
  const confluence = options.confluenceSources;
  const github = new Map(options.githubSources?.map(channel => [channel.connectorId,channel]));
  const canonical = options.canonicalGitHubSources?.workspaceId === workspace.id ? options.canonicalGitHubSources : undefined;
  const control = () => ({ deadline: Math.min(request.deadline,clock.now().getTime()+30_000) });
  const inventory = (channel: GitHubSourceChannel,connectorId: string) =>
    channel.inventory({ sessionToken: proof.sessionToken },{ workspaceId: workspace.id,connectorId },control()).catch(() => missing());
  const documents = new MongoKnowledgeDocuments(request), sourceRepo = new MongoKnowledgeSources(request,options.managedSources ?? [],
    new Map([...github].map(([connectorId,channel]) => [connectorId,() => inventory(channel,connectorId)])),
    new Map([...github].map(([connectorId,channel]) => [connectorId,channel.verificationKey])),
    canonical && { inventory: connectorId => inventory(canonical,connectorId),verificationKey: canonical.verificationKey },
    confluence && { key: confluence.verificationKey, fence: confluence.fence,
      inventory: connectorId => confluence.inventory(organisation.id,workspace.id,{ sessionToken: proof.sessionToken },connectorId)
        .catch(() => missing()) });
  const fenceConfluenceOrigins = sourceRepo.fenceConfluenceOrigins.bind(sourceRepo);
  const requireConfluenceDisclosure = () => { if (confluence) request.requireAtDisclosure(fenceConfluenceOrigins); };
  const refineryRepo = new MongoRefinery(request);
  const evaluations = new MongoKnowledgeEvaluation(request);
  const accountsById = new Map<string,ReturnType<AccountRepository["findById"]>>();
  const accounts: AccountRepository = {
    findById: async id => {
      let found = accountsById.get(id);
      if (!found) {
        found = runtime.transaction("knowledge-account",tx => new IamState(tx,actor.organisationId).account({ id }));
        accountsById.set(id,found);
      }
      return structuredClone(await found);
    },
    create: async () => missing(),findByEmail: async () => missing(),listUsersByOrganisation: async () => missing()
  };
  const workspaces = { findById: async (id: string) => id === workspace.id ? workspace : null,
    listByOrganisation: async (id: string) => id === organisation.id ? [workspace] : [] };
  const memberships = { listByWorkspace: async (ws: string) => ws === workspace.id ? a.memberships : [],
    findByWorkspaceAndUser: async (ws: string,id: string) => ws === workspace.id ? a.memberships.find(m => m.userId === id) ?? null : null };
  const organisations = { findById: async (id: string) => id === organisation.id ? organisation : null };
  const audit = new AuditService(new MongoAuditEvents(runtime),clock,ids);
  const confluenceAuthority = (projection: ConfluenceSourceProjection, id: string, who: RequestActor, ws: string) => {
    if (who.organisationId !== organisation.id || who.principalId !== projection.ownerId) return null;
    const { selection } = projection;
    const targets = (selection.kind === "spaces" ? selection.spaceIds :
      [selection.kind === "page-tree" ? "tree:" + selection.pageId : selection.pageId]).map(providerResourceId =>
      ({ providerResourceId,capability: "read",region: null }));
    const credential: CredentialAuthority = {
      connectorId: id,ownership: { type: "workspace",organisationId: organisation.id,workspaceId: ws },ownerId: projection.ownerId,
      provider: "confluence",authentication: sourceAuthentication("confluence",true),version: projection.binding.accessRevision,
      active: true,issuedAt: Date.parse(projection.issuedAt),expiresAt: projection.validUntil,targets
    };
    return { credential,policy: organisation.connectorPolicy,current: () => clock.now().getTime() < request.deadline,
      validity: (use: ConnectorUse) => use.purpose === "background" ? null :
        connectorValidity(credential,organisation.connectorPolicy,ws,who.principalId,use,[],clock.now().getTime()) };
  };
  const governance = {
    async prepare(who: RequestActor,ws: string,id: string) {
      if (await sourceRepo.managesConfluence(ws,id)) {
        const projection = await sourceRepo.confluenceProjection(ws,id);
        return projection ? confluenceAuthority(projection,id,who,ws) : null;
      }
      const projected = await sourceRepo.githubProjection(ws,id);
      const samePrincipal = who.principalId === actor.principalId;
      if (projected && who.organisationId === organisation.id && (samePrincipal || projected.mode === "managed")) {
        const connector = (await sourceRepo.findConnector(ws,id))!;
        const credential: CredentialAuthority = { connectorId: id,ownership: connector.ownership,ownerId: projected.ownerId,
          provider: "github",authentication: sourceAuthentication("github",projected.mode === "independent"),version: projected.credentialRevision,
          active: true,issuedAt: Date.parse(projected.issuedAt),expiresAt: projected.validUntil,
          targets: projected.repositories.map(id => ({ providerResourceId: String(id),capability: "read",region: null })) };
        return { credential,policy: organisation.connectorPolicy,current: () => clock.now().getTime() < request.deadline,
          validity: (use: ConnectorUse) => use.purpose === "background" ||
            (!samePrincipal && use.purpose !== "derived-read") ||
            use.credentialVersion !== undefined && use.credentialVersion !== credential.version ||
            !credential.targets.some(t => t.providerResourceId === use.providerResourceId && t.region === use.region && t.capability === use.capability)
            ? null : projected.validUntil };
      }
      const managed = await sourceRepo.managed(ws,id);
      if (!managed || who.organisationId !== organisation.id) return null;
      const { fixture,resources } = managed, c = fixture.connector;
      const credential: CredentialAuthority = { connectorId: id,ownership: c.ownership,ownerId: null,provider: c.provider,
        authentication: sourceAuthentication(c.provider,false),version: 1,active: true,issuedAt: Date.parse(c.createdAt),
        expiresAt: fixture.expiresAt,targets: resources.map(r => ({ providerResourceId: r.providerResourceId,capability: "read",region: null })) };
      return { credential,policy: organisation.connectorPolicy,current: () => clock.now().getTime() < request.deadline,
        validity: (use: ConnectorUse) => use.purpose === "background" ? null : connectorValidity(credential,organisation.connectorPolicy,ws,who.principalId,use,[],clock.now().getTime()) };
    }
  };
  const authorisation = new PolicyAuthorisationService({ governance: () => governance,clock,accounts,organisations,workspaces,memberships,
    access: { current: async () => request.iamRevision },grants: { listByWorkspace: async ws => ws === workspace.id ? a.grants : [] },sources: sourceRepo,audit });
  const deps = { authorisation,clock,ids,audit,workspaces,organisations };
  const sources = new SourceService({ ...deps,reader: sourceRepo,transactions: sourceRepo,knowledge: documents,governance,
    ingestion: sourceRepo,refinery: refineryRepo,
    repositorySource: { manages: id => sourceRepo.managesGitHub(workspace.id,id),async snapshot(source) {
      const channel = github.get(source.connectorId) ?? canonical;
      const projection = await sourceRepo.githubProjection(workspace.id,source.connectorId);
      if (!proof.csrfToken || !channel || !projection) return missing();
      const saved = await request.retrievalTransaction("github-source-revision", rows => rows.one("source_bindings",{ id: source.id }));
      if (!saved || fingerprint(saved.value) !== fingerprint(source)) return missing();
      const result = githubSourceBatch.safeParse(await channel.snapshot(proof,
        { workspaceId: workspace.id,connectorId: source.connectorId,sourceId: source.id,sourceRevision: saved.revision },control())
        .catch(() => missing()));
      if (!result.success || result.data.credentialRevision !== projection.credentialRevision) return missing();
      request.narrow(result.data.validUntil);
      await request.disclose();
      const { acquisitionId,items,failures } = result.data;
      return { acquisitionId,items,failures };
    } },
    confluenceSource: { manages: id => sourceRepo.managesConfluence(workspace.id,id),async snapshot(source) {
      if (!proof.csrfToken || !confluence) return missing();
      const saved = await request.retrievalTransaction("confluence-source-revision", rows => rows.one("source_bindings",{ id: source.id }));
      if (!saved || fingerprint(saved.value) !== fingerprint(source)) return missing();
      const result = confluenceSourceBatch.safeParse(await confluence.snapshot(organisation.id,workspace.id,proof,
        { connectorId: source.connectorId,sourceId: source.id,sourceRevision: saved.revision,...control() }).catch(() => missing()));
      if (!result.success || result.data.projection.binding.id !== source.connectorId) return missing();
      request.narrow(result.data.projection.validUntil);
      await request.disclose();
      const { acquisitionId,items,failures,priorSnapshotIds,remaining } = result.data;
      return { acquisitionId,items,failures,priorSnapshotIds,remaining };
    } },
    catalogue: { github: [],jira: [],confluence: [] } });
  const ingestion = new IngestionService({ reader: sourceRepo,transactions: sourceRepo,sources,clock,audit });
  const refinery = new RefineryService({ ...deps,knowledge: documents,reader: refineryRepo,transactions: refineryRepo,ingestion,workflow: step => step() });
  const knowledge = new KnowledgeService({ ...deps,reader: documents,transactions: documents,provenance: refinery });
  const config = options.productionRetrieval;
  const store = config && new MongoRetrieval(request,config.embedding,config.distribution,async doc => {
    const proof = await knowledge.citationReadProof({ ...actor,requestId: "retrieval-index" },workspace.id,doc.id);
    if (proof.revision !== request.iamRevision) missing();
    request.narrow(proof.validUntil);
    await request.disclose();
  },config.chunking,config.retryUncertain,undefined,config.allowProfileMigration ? async doc => {
    const who = { ...actor,requestId: "retrieval-migration" };
    const proof = await authorisation.requireForWrite({ ...who,workspaceId: workspace.id,action: "permission:manage" });
    if (proof.revision !== request.iamRevision) missing();
    request.narrow(proof.validUntil);
    if (doc) {
      const publish = await publication.indexingAccess(who,doc);
      if (publish.revision !== request.iamRevision) missing();
      request.narrow(publish.validUntil);
    }
    await request.disclose();
  } : undefined,config.supportedEmbeddings);
  const protectedReviews = new MongoConfluencePublicationReviews(request, confluence?.verificationKey,
    !config && runtime.isCredentialFixture() ? options.syntheticConfluenceReviewEntitlements : undefined);
  const publications = store ?? new MongoPublication(request, options.failIndex, protectedReviews, sourceRepo);
  const production = store && config && new ProductionRanker({ store,embedding: config.embedding,voyage: config.voyage,search: store.atlas,
    resolve: async vector => {
      const active = await store.serving();
      const provider = [config.embedding,...(config.supportedEmbeddings ?? [])].find(p => p.configuration.version === active.embedding.version);
      if (vector && !provider) throw new PlatformConflictError("Serving embedding profile is unavailable");
      return { embedding: provider ?? config.embedding,version: active.embedding.version,search: active.atlas,chunking: active.chunking };
    },
    ids,narrow: deadline => request.narrow(deadline),defaultTier: config.defaultTier,organisationId: organisation.id,workspaceId: workspace.id,monotonic: () => performance.now(),
    ...(config.chunking && { chunking: config.chunking.version }),remainingAuthorityMs: () => request.deadline-clock.now().getTime(),disclose: () => request.disclose() });
  const publication: PublicationService = new PublicationService({ ...deps,reader: publications,transactions: publications,knowledge,memberships,accounts,protectedReviews });
  const retrieval = new RetrievalService({ chunks: publications,publications,knowledge,refinery,...(production && { production }) });
  const freshness = new KnowledgeFreshnessService({ knowledge,publications,refinery: refineryRepo,sources,clock,
    ...(store && { generationState: doc => store.freshness(doc) }) });
  const evaluation = new EvaluationService({ ...deps,reader: evaluations,transactions: evaluations,retrieval });
  const permissions = new ResourceGrantService({ ...deps,knowledge: documents,sources: sourceRepo,
    documentProvenance: (who,ws,doc) => knowledge.documentProvenanceValidity(who,ws,doc),
    agents: { listByWorkspace: async () => [] },grants: { listByWorkspace: async () => a.grants },
    transactions: { addGrant: async () => missing(),removeGrant: async () => missing() } });
  return { knowledge,sources,ingestion,sourceRepo,refinery,publication,retrieval,freshness,evaluation,permissions,requireConfluenceDisclosure };
}

export function durableKnowledge(runtime: MongoInfrastructure,org: string,clock: Clock,ids: IdGenerator,ws: string,authenticate: Authenticator,
  options: ControlledKnowledgeOptions) {
  let admission: Admission | undefined, services: ReturnType<typeof compose> | undefined;
  let admittedToken: string | undefined, admittedCsrf: string | undefined;
  async function open(token: string,csrf?: string) {
    if (admission && token === admittedToken && csrf === admittedCsrf) return admission.user;
    admission = await admit(runtime,org,ws,clock,authenticate,token,csrf);
    admittedToken = token;
    admittedCsrf = csrf;
    services = compose(admission,ids,options,{ sessionToken: token,csrfToken: csrf ?? "" });
    return admission.user;
  }
  const auth: ActorAuthentication = { authenticate: token => open(token),authenticateMutation: (token,csrf) => open(token,csrf) };
  const getAuth = async () => auth;
  const source = sourceOperations(async () => services!.sources,getAuth);
  const guarded = <K extends "publication" | "retrieval" | "evaluation" | "freshness">(name: K) => async () => {
    const current = services!;
    current.requireConfluenceDisclosure();
    return current[name];
  };
  const handlers: Partial<Record<Operation,Handler>> = {
    evaluatePermission: evaluatePermissionOperation(getAuth,async () => services!.permissions),
    ...knowledgeOperations(async () => services!.knowledge,getAuth),
    ...publicationOperations(guarded("publication"),getAuth),
    ...evaluationOperations(guarded("evaluation"),getAuth),
    ...retrievalOperations(guarded("retrieval"),guarded("freshness"),getAuth),
    listSources: source.listSources,getSource: source.getSource,createSource: source.createSource,updateSource: source.updateSource,
    listSourceSnapshots: source.listSourceSnapshots,previewSource: source.previewSource,syncSource: source.syncSource,listConnectors: source.listConnectors,
    ...ingestionOperations(async () => services!.ingestion,getAuth,async (workspaceId,id,authenticateActor) => {
      const actor = await authenticateActor(auth), ingestion = services!.ingestion;
      let job = await ingestion.get(actor,workspaceId,id);
      if (job.status === "queued") job = (await ingestion.start(actor,workspaceId,id)).job;
      if (job.status !== "running") throw new PlatformConflictError("Job is not runnable");
      const access = await ingestion.access(actor,workspaceId,job,true);
      const steps = [["normalising",25],["extracting",45],["analysing",70],["ready-for-refinement",90]] as const;
      for (const [stage,progress] of steps.slice(0,2)) if (job.progress < progress) job = await ingestion.advance(actor,workspaceId,job,stage,progress);
      if (job.status === "cancelled") return job;
      await services!.sourceRepo.resumeProcessing(job,actor.requestId,access);
      const output = await extractIngestion(job,access.snapshots,async () => { await admission!.request.disclose(); return true; },
        options.processSnapshot).catch(async (error: unknown) => {
        if (!(error instanceof ExtractionFailure)) throw error;
        await ingestion.failRunning(job,actor);
        throw new PlatformConflictError("Processing stopped; reload the ingestion job");
      });
      if (!output) throw new PlatformConflictError("Ingestion interrupted");
      for (const [stage,progress] of steps.slice(2)) if (job.progress < progress) job = await ingestion.advance(actor,workspaceId,job,stage,progress);
      return ingestion.complete(actor,workspaceId,job,output);
    }),
    ...refineryOperations(async () => services!.refinery,getAuth,async (_workspaceId,authenticateActor,prepare) => {
      const actor = await authenticateActor(auth);
      const execution = await prepare(services!.refinery,actor);
      return execution.commit(actor,await execution.execute());
    })
  };
  const recover: Partial<Record<Operation,(actor: RequestActor,id: string) => Promise<unknown>>> = {
    createCollection: (actor,id) => services!.knowledge.getCollection(actor,ws,id),
    createQuickNote: (actor,id) => services!.knowledge.getQuickNote(actor,ws,id),
    createDocument: (actor,id) => services!.knowledge.getDocument(actor,ws,id),
    promoteQuickNote: (actor,id) => services!.knowledge.getDocument(actor,ws,id),
    createSource: (actor,id) => services!.sources.getSource(actor,ws,id),
    createEvaluationDataset: async (actor,id) => (await services!.evaluation.listDatasetVersions(actor,ws,id)).find(d => d.version === 1),
    runEvaluation: async (actor,id) => (await services!.evaluation.listRuns(actor,ws)).find(r => r.id === id)
  };
  async function replay(operation: Operation,input: TransportRequest,key?: string) {
    const read = recover[operation];
    if (!key || !read) return null;
    if (!input.trustedOrigin) throw new CsrfError();
    const user = await open(input.sessionToken ?? "",input.csrfToken ?? "");
    let body: unknown;
    try { body = JSON.parse(input.body ?? ""); } catch { throw new RequestError(400,"BAD_REQUEST","Invalid request"); }
    const receipt = await admission!.request.bindCommand(key,operation,fingerprint({ operation,params: input.params,body }));
    if (!receipt) return null;
    const data = await read({ principalId: user.id,organisationId: user.organisationId,requestId: input.requestId },receipt.resourceId);
    if (!data) missing();
    if (fingerprint(data) !== receipt.resultDigest) throw new PlatformConflictError("Committed resource has changed");
    return { status: 201,body: { data } };
  }
  async function assistantRetrieval(token: string): Promise<Pick<RetrievalService,"search"|"getCitation">> {
    const user = await open(token);
    services!.requireConfluenceDisclosure();
    function check(who: RequestActor,workspaceId: string) {
      if (who.principalId !== user.id || who.organisationId !== org || workspaceId !== ws) missing();
    }
    return { async search(who,workspaceId,input) {
      check(who,workspaceId);
      if (!input.documentScope) missing();
      const results = await services!.retrieval.search(who,workspaceId,input);
      await admission!.request.disclose();
      return results;
    },async getCitation(who,workspaceId,documentId,revisionId,chunkId) {
      check(who,workspaceId);
      const citation = await services!.retrieval.getCitation(who,workspaceId,documentId,revisionId,chunkId);
      await admission!.request.disclose();
      return citation;
    } };
  }
  return { handlers,replay,assistantRetrieval, async disclose() {
    if (!admission) throw new AuthenticationError();
    try { await admission.request.disclose(); } catch (e) {
      if (e instanceof PersistenceError && e.code === "not_found") missing();
      throw e;
    }
  } };
}
