import { chunkingV1,embeddingProfiles,embeddingV1,estimateMicroUsd,productionChunks,retrievalLimits,retrievalProfiles,tokenBound,validVector,voyageV1,
  type ChunkingProfile,type DocumentRevision,type KnowledgeChunk,type KnowledgeDocument,type Publication,type RetrievalTier } from "@agentcontext/domain";
import type { AuthorisationWriteProof,DistributionPurpose,EmbeddingProvider,GenerationMember,RetrievalDistribution } from "@agentcontext/ports";
import { compatible,eligibleMember,migrationCandidates,moveServingPointer,prepareMigration,servingRow,type CorpusMigration } from "./retrieval-corpus";
import { beginRetrievalAttempt,usageEstimate } from "./retrieval-attempt";
import { AtlasSearch,lexicalIndex,projectionId } from "./atlas-search";
import { KnowledgeRequest,KnowledgeRows,digestText,requireState,retainGeneration,same } from "./knowledge-state";
import { MongoPublication } from "./knowledge-publication";
import { PersistenceError } from "./errors";
import { fingerprint,type Row } from "./schema";

type Generation = Row<"retrieval_generations">;
export class MongoRetrieval extends MongoPublication {
  readonly productionIndexing = true;
  readonly atlas: AtlasSearch;
  private readonly chunking: ChunkingProfile;
  constructor(request: KnowledgeRequest,private readonly embeddings: EmbeddingProvider,private readonly distribution: RetrievalDistribution,
    private readonly authorizeDocument: (doc: KnowledgeDocument) => Promise<void>,chunking: ChunkingProfile = chunkingV1,
    private readonly retryUncertain = false,private readonly monotonic = () => performance.now(),
    private readonly migrationAuthority?: (doc?: KnowledgeDocument) => Promise<void>,
    private readonly supportedEmbeddings: readonly EmbeddingProvider[] = []) {
    super(request);
    this.chunking = Object.freeze({ ...chunking });
    this.atlas = new AtlasSearch(request.runtime.db,embeddings.configuration);
  }

  async permit(purpose: DistributionPurpose,documentId: string | null,revisionId: string | null) {
    const { organisationId,workspaceId,principalId } = this.request.actor;
    requireState(await this.distribution.permits({ organisationId,workspaceId,principalId,purpose,documentId,revisionId }));
  }
  private async profile(rows: KnowledgeRows,version: string,definition: unknown) {
    const stored = await rows.one("retrieval_profiles",{ id: version });
    if (stored) requireState(same(JSON.parse(stored.definition),definition));
    else await rows.insert("retrieval_profiles",{ id: version,definition: JSON.stringify(definition),createdAt: this.request.clock.now().toISOString() });
  }
  async freshness(doc: KnowledgeDocument) {
    return this.request.retrievalTransaction("retrieval-freshness",async rows => {
      const generations = await rows.list("retrieval_generations",{ documentId: doc.id });
      return { active: generations.find(g => g.status === "active" && g.revisionId === doc.searchableRevisionId)?.id ?? null,
        pending: generations.filter(g => g.revisionId === doc.publishedRevisionId && ["building","waiting"].includes(g.status)).length,
        failed: generations.filter(g => g.revisionId === doc.publishedRevisionId && g.status === "failed").length };
    });
  }
  private get target() { return { embedding: this.embeddings.configuration.version,chunking: this.chunking.version }; }
  async serving() {
    const head = await this.request.retrievalTransaction("retrieval-serving",servingRow) ?? this.target;
    const embedding = Object.values(embeddingProfiles).find(p => p.version === head.embedding);
    requireState(embedding);
    return { embedding,chunking: head.chunking,atlas: new AtlasSearch(this.request.runtime.db,embedding) };
  }
  async pinProfile(tier: RetrievalTier) {
    const serving = await this.serving();
    const profile = retrievalProfiles[tier];
    const version = profile.version+"-"+fingerprint([serving.embedding.version,serving.chunking]).slice(0,16);
    await this.request.retrievalTransaction("retrieval-profile",rows => this.profile(rows,version,
      { ...profile,embedding: serving.embedding.version,chunking: serving.chunking,lexicalIndex,vectorIndex: serving.atlas.vectorName,limits: retrievalLimits,
        fusion: "rrf-v1",reranker: voyageV1.version,failure: "closed" }));
    return version;
  }
  async pin(documents: readonly KnowledgeDocument[],publicationIds: readonly string[]): Promise<GenerationMember[]> {
    const docs = new Map(documents.map(d => [d.id,d]));
    requireState(docs.size <= retrievalLimits.generations);
    return this.request.retrievalTransaction("retrieval-pin",async r => {
      const serving = await servingRow(r);
      const gens = await r.list("retrieval_generations",{ status: "active",documentId: { $in: [...docs.keys()] },
        publicationId: { $in: [...publicationIds] } },retrievalLimits.generations);
      requireState(gens.length === docs.size);
      const members: GenerationMember[] = [];
      for (const g of gens) {
        const doc = docs.get(g.documentId)!;
        requireState(serving && compatible(g,serving) && g.collectionId === doc.collectionId &&
          g.revisionId === doc.searchableRevisionId && (await r.one("retrieval_active",{ id: doc.id }))?.generationId === g.id &&
          members.length+g.manifest.length <= retrievalLimits.members);
        const chunks = await r.list("retrieval_chunks",{ id: { $in: g.manifest } });
        const byId = new Map(chunks.map(c => [c.id,c.value]));
        requireState(g.manifestHash === fingerprint(g.manifest.map(id => byId.get(id))));
        for (const [ordinal,id] of g.manifest.entries()) {
          const chunk = byId.get(id);
          requireState(chunk && chunk.id === id && chunk.ordinal === ordinal && chunk.documentId === doc.id && chunk.collectionId === doc.collectionId &&
            chunk.publicationId === g.publicationId && chunk.revisionId === g.revisionId && chunk.workspaceId === doc.workspaceId && digestText(chunk.content) === chunk.contentHash);
          members.push({ generationId: g.id,chunk });
        }
      }
      return members;
    });
  }
  override async listChunks(ws: string,filter?: { chunkIds?: readonly string[]; documentIds?: readonly string[] }) {
    const legacy = await super.listChunks(ws,filter);
    const chunks = await this.request.read(ws,async r => {
      const generations = await r.list("retrieval_generations",{ status: { $in: ["active","retained"] },
        ...(filter?.documentIds && { documentId: { $in: [...filter.documentIds] } }),
        ...(filter?.chunkIds && { manifest: { $in: [...filter.chunkIds] } }) });
      const selected = new Map<string,KnowledgeChunk>();
      for (const generation of generations) {
        const stored = await r.list("retrieval_chunks",{ id: { $in: generation.manifest } });
        const byId = new Map(stored.map(row => [row.id,row.value]));
        const manifest = generation.manifest.map(id => byId.get(id));
        requireState(manifest.length === stored.length && generation.manifestHash === fingerprint(manifest));
        for (const chunk of manifest) {
          requireState(chunk && chunk.documentId === generation.documentId && chunk.revisionId === generation.revisionId &&
            chunk.publicationId === generation.publicationId && chunk.workspaceId === ws && digestText(chunk.content) === chunk.contentHash);
          if (!filter?.chunkIds || filter.chunkIds.includes(chunk.id)) selected.set(chunk.id,chunk);
        }
      }
      return [...selected.values()];
    });
    return [...legacy,...chunks];
  }
  private async currentPublication(r: KnowledgeRows,p: Publication,doc: KnowledgeDocument) {
    const d = await r.one("knowledge_documents",{ id: doc.id }), pub = await r.one("knowledge_publications",{ id: p.id });
    const review = await r.one("knowledge_reviews",{ "value.documentId": doc.id,"value.revisionId": p.revisionId,"value.status": "published" });
    requireState(d && d.value.status !== "archived" && d.value.publishedRevisionId === p.revisionId && d.value.collectionId === doc.collectionId &&
      pub?.value.status === "published" && pub.value.documentId === doc.id && pub.value.revisionId === p.revisionId && review &&
      await r.one("knowledge_approvals",{ reviewId: review.id,"value.reviewerId": p.approvedBy,invalidatedAt: null }));
    return { d,pub };
  }
  issue(id: string,kind: Exclude<DistributionPurpose,"document-embedding">,profile: string,inputs: string[],reservedMicroUsd: number,generationId: null) {
    requireState(generationId === null && (kind === "query-embedding" || kind === "rerank"));
    return beginRetrievalAttempt(this.request,{ id,kind,profile,inputs,reservedMicroUsd,generationId },retrievalLimits.timeoutMs);
  }
  override async indexPublication(input: Publication,document: KnowledgeDocument,proof: AuthorisationWriteProof) {
    const p = structuredClone(input),doc = structuredClone(document),pin = { ...proof },ws = this.request.scope.workspaceId;
    const deadline = this.monotonic()+retrievalLimits.maxIndexMs;
    const remaining = () => {
      const ms = Math.floor(Math.min(deadline-this.monotonic(),this.request.deadline-this.request.clock.now().getTime(),retrievalLimits.timeoutMs));
      requireState(ms > 0);
      return ms;
    };
    requireState(pin.revision === this.request.iamRevision && doc.organisationId === this.request.scope.organisationId && doc.workspaceId === ws);
    this.request.narrow(pin.validUntil);
    await this.authorizeDocument(doc);
    const revision = await this.request.retrievalTransaction("retrieval-material",async r => {
      const { pub } = await this.currentPublication(r,p,doc);
      const rev = await r.one("knowledge_revisions",{ id: p.revisionId,"value.documentId": doc.id });
      requireState(rev && rev.value.contentHash === digestText(rev.value.markdown));
      doc.title = pub.title;
      return rev.value;
    });
    // A publish always follows the serving profile. Only an explicit reindex of a
    // currently serving revision may propose a workspace-wide profile change.
    const serving = await this.request.retrievalTransaction("retrieval-writer-profile",async rows => {
      const head = await servingRow(rows);
      if (!head || compatible(head,this.target)) return null;
      const pointer = await rows.one("retrieval_active",{ id: doc.id });
      const served = pointer && await rows.one("retrieval_generations",{ id: pointer.generationId,status: "active" });
      if (served?.revisionId === revision.id) return null;
      const definition = await rows.one("retrieval_profiles",{ id: head.chunking });
      requireState(definition);
      const chunking: ChunkingProfile = JSON.parse(definition.definition);
      requireState(chunking.version === head.chunking);
      return { head,chunking };
    });
    if (serving) {
      const provider = [this.embeddings,...this.supportedEmbeddings].find(p => p.configuration.version === serving.head.embedding);
      requireState(provider);
      const writer = new MongoRetrieval(this.request,provider,this.distribution,this.authorizeDocument,serving.chunking,
        this.retryUncertain,this.monotonic,undefined,this.supportedEmbeddings);
      return writer.indexServingPublication(p,doc,pin,revision,null,remaining);
    }
    const migration = await prepareMigration(this.request,this.target,async () => {
      requireState(this.migrationAuthority); await this.migrationAuthority();
    });
    if (migration) requireState(migration.members.some(m => m.documentId === doc.id && m.revisionId === revision.id && m.publicationId === p.id));
    return this.indexServingPublication(p,doc,pin,revision,migration,remaining);
  }
  private async indexServingPublication(p: Publication,doc: KnowledgeDocument,pin: AuthorisationWriteProof,
    revision: DocumentRevision,migration: CorpusMigration | null,remaining: () => number) {
    const ws = this.request.scope.workspaceId;
    const binding = { collectionId: doc.collectionId,documentId: doc.id,revisionId: revision.id,publicationId: p.id };
    let chunks: KnowledgeChunk[];
    try { chunks = await productionChunks(doc,revision,p,this.chunking); }
    catch {
      const id = fingerprint([this.request.scope,binding,this.chunking,revision.contentHash,this.embeddings.configuration,"chunk-failure"]);
      await this.request.retrievalTransaction("retrieval-chunk-failure",async r => {
        const { d,pub } = await this.currentPublication(r,p,doc);
        if (await r.one("retrieval_generations",{ id })) return;
        const active = await r.one("retrieval_active",{ id: doc.id });
        await r.insert("retrieval_generations",{ id,...binding,manifest: [],manifestHash: fingerprint([]),contentHash: revision.contentHash,
          chunking: this.chunking.version,embedding: this.embeddings.configuration.version,previous: active?.generationId ?? null,
          previousRevision: d.value.searchableRevisionId,createdAt: this.request.clock.now().toISOString(),status: "failed",
          failure: "unsupported-revision",reservedMicroUsd: 0 });
        if (pub.value.indexingStatus !== "indexed") await r.replace("knowledge_publications",p.id,pub.revision,
          { title: pub.title,value: { ...pub.value,indexingStatus: "failed",indexingAttempt: pub.value.indexingAttempt+1 } });
      });
      return "conflict" as const;
    }
    const manifest = chunks.map(c => c.id), manifestHash = fingerprint(chunks);
    const baseId = fingerprint([this.request.scope,binding,manifestHash,this.embeddings.configuration,lexicalIndex,this.atlas.vectorName]);
    const generationId = migration ? fingerprint([baseId,migration.members.find(m => m.documentId === doc.id)!.generationId]) : baseId;
    const prior = await this.request.retrievalTransaction("retrieval-stage",async r => {
      const { d } = await this.currentPublication(r,p,doc);
      const pointer = await r.one("retrieval_active",{ id: doc.id });
      const active = pointer && await r.one("retrieval_generations",{ id: pointer.generationId,status: "active" });
      if (active && compatible(active,this.target) && active.revisionId === revision.id && active.manifestHash === manifestHash) return "active" as const;
      const g = await r.one("retrieval_generations",{ id: generationId });
      if (g) {
        requireState(g.manifestHash === manifestHash && same(g.manifest,manifest) && g.status !== "retained");
        if (g.status === "active") requireState(pointer?.generationId === g.id && d.value.searchableRevisionId === revision.id);
        if (g.status === "failed" && this.retryUncertain) return "building" as const;
        return g.status;
      }
      await this.profile(r,this.embeddings.configuration.version,this.embeddings.configuration);
      await this.profile(r,this.chunking.version,this.chunking);
      await r.insert("retrieval_generations",{ id: generationId,...binding,manifest,manifestHash,embedding: this.embeddings.configuration.version,
        chunking: this.chunking.version,contentHash: revision.contentHash,previous: pointer?.generationId ?? null,
        previousRevision: d.value.searchableRevisionId,createdAt: this.request.clock.now().toISOString(),status: "building",failure: null,reservedMicroUsd: 0 });
      return "building" as const;
    });
    if (prior === "active") return "updated" as const;
    if (prior === "failed") return "conflict" as const;
    for (let i = 0; i < chunks.length; i += embeddingV1.batchSize) {
      const batch = chunks.slice(i,i+embeddingV1.batchSize);
      const firstId = fingerprint([generationId,batch.map(c => c.id)]);
      const first = await this.request.read(ws,r => r.one("retrieval_operations",{ id: firstId }));
      if (first?.state === "settled") continue;
      let id = firstId;
      if (first) {
        requireState(this.retryUncertain && (first.state === "unknown" || this.request.clock.now().getTime() >= Date.parse(first.expiresAt)));
        id = fingerprint([firstId,"operator-retry"]);
        const second = await this.request.read(ws,r => r.one("retrieval_operations",{ id }));
        if (second?.state === "settled") continue;
        if (second) {
          requireState(second.state === "issued" && this.request.clock.now().getTime() >= Date.parse(second.expiresAt));
          await this.authorizeDocument(doc);
          await this.permit("document-embedding",doc.id,revision.id);
          try { await this.request.retrievalTransaction("retrieval-exhausted",async r => {
            const retry = await r.one("retrieval_operations",{ id,originalId: firstId,issueDigest: second.issueDigest,revision: second.revision,
              state: "issued",generationId,profile: this.embeddings.configuration.version,kind: "document-embedding" });
            const g = await r.one("retrieval_generations",{ id: generationId,status: "building" });
            requireState(g && retry && same(retry.inputs,batch.map(c => c.contentHash)) && this.request.clock.now().getTime() >= Date.parse(retry.expiresAt));
            await r.replace("retrieval_operations",id,retry.revision,{ ...retry,state: "unknown",recoveredBy: this.request.actor.principalId,
              recoverySessionId: this.request.actor.sessionId,recoveredAt: this.request.clock.now().toISOString() });
            await r.replace("retrieval_generations",g.id,g.revision,{ ...g,status: "failed",failure: "retry-exhausted" });
          }); } catch (error) {
            if (!(error instanceof PersistenceError && error.code === "unknown_outcome")) throw error;
            const recorded = await this.request.runtime.readRecoveryReceipt(tx => new KnowledgeRows(tx,this.request.scope).one("retrieval_operations",{
              id,originalId: firstId,generationId,issueDigest: second.issueDigest,state: "unknown",recoveredBy: this.request.actor.principalId,
              recoverySessionId: this.request.actor.sessionId }));
            requireState(recorded);
          }
          return "conflict" as const;
        }
      }
      await this.authorizeDocument(doc);
      await this.permit("document-embedding",doc.id,revision.id);
      remaining();
      const attempt = await beginRetrievalAttempt(this.request,{ id,kind: "document-embedding",profile: this.embeddings.configuration.version,
        inputs: batch.map(c => c.contentHash),reservedMicroUsd: estimateMicroUsd(batch.reduce((sum,c) => sum+tokenBound(c.content),0)),generationId },
        remaining(),first ?? undefined);
      let tokens: number | null = 0;
      let outputHash: string | null = null;
      try {
        await this.permit("document-embedding",doc.id,revision.id);
        await this.request.disclose();
        const attemptMs = Math.min(remaining(),attempt.expires-this.request.clock.now().getTime());
        requireState(attemptMs > 0);
        const signal = AbortSignal.timeout(attemptMs);
        tokens = null;
        const response = structuredClone(await this.embeddings.embed(batch.map(c => c.content),signal));
        tokens = response.tokens;
        requireState(response.vectors.length === batch.length && response.vectors.every(v => validVector(v,this.embeddings.configuration.dimensions)));
        outputHash = fingerprint(response.vectors.map(v => fingerprint(v)));
        await this.authorizeDocument(doc);
        await this.permit("document-embedding",doc.id,revision.id);
        await this.request.retrievalTransaction("retrieval-install",async r => {
          const op = await r.one("retrieval_operations",{ id,state: "issued",generationId });
          requireState(this.request.clock.now().getTime() < attempt.expires && op && attempt.owns(op) && same(op.inputs,batch.map(c => c.contentHash)));
          for (const [j,chunk] of batch.entries()) {
            const stored = await r.one("retrieval_chunks",{ id: chunk.id });
            if (stored) requireState(same(stored.value,chunk));
            else await r.insert("retrieval_chunks",{ id: chunk.id,value: chunk });
            const vector = response.vectors[j]!;
            await r.insert("retrieval_projections",{ id: projectionId(generationId,chunk.id),...binding,generationId,chunkId: chunk.id,
              ordinal: chunk.ordinal,content: chunk.content,contentHash: chunk.contentHash,title: doc.title,headingPath: chunk.headingPath,
              embeddingProfile: this.embeddings.configuration.version,[this.atlas.path]: vector,vectorHash: fingerprint(vector),operationId: id });
          }
          await r.replace("retrieval_operations",id,op.revision,{ ...op,state: "settled",tokens,estimatedMicroUsd: usageEstimate(op,tokens),outputHash });
          requireState(this.request.clock.now().getTime() < attempt.expires);
        });
      } catch (error) {
        if (outputHash && error instanceof PersistenceError && error.code === "unknown_outcome") {
          const receipt = await this.request.runtime.readRecoveryReceipt(tx =>
            new KnowledgeRows(tx,this.request.scope).one("retrieval_operations",{ id,state: "settled",generationId,outputHash }));
          if (receipt && attempt.owns(receipt)) { await this.request.disclose(); continue; }
        }
        await attempt.settle(tokens,false);
        await this.request.retrievalTransaction("retrieval-failure",async r => {
          const g = await r.one("retrieval_generations",{ id: generationId,status: "building" });
          const replacement = id === firstId && await r.one("retrieval_operations",{ id: fingerprint([firstId,"operator-retry"]) });
          if (g && !replacement) await r.replace("retrieval_generations",g.id,g.revision,{ ...g,status: "failed",failure: "embedding-outcome-uncertain" });
        });
        throw error;
      }
    }
    const g = await this.request.retrievalTransaction("retrieval-complete",async r => {
      const gen = await r.one("retrieval_generations",{ id: generationId,status: { $in: ["building","waiting"] } });
      requireState(gen);
      await this.complete(r,gen,chunks);
      if (gen.status === "building") await r.replace("retrieval_generations",gen.id,gen.revision,{ ...gen,status: "waiting" });
      return gen;
    });
    await this.visible(g,chunks,remaining);
    if (migration) return this.activateMigration(migration,pin,remaining);
    await this.authorizeDocument(doc);
    remaining();
    return this.activateDocument(g,chunks,p,doc,pin);
  }
  private async visible(g: Generation,chunks: KnowledgeChunk[],remaining: () => number) {
    const { manifest,id: generationId } = g;
    requireState(await this.atlas.ready(remaining()));
    for (let i = 0; i < manifest.length; i += 64) {
      const members = chunks.slice(i,i+64).map(c => ({ generationId,chunkId: c.id,collectionId: c.collectionId,documentId: c.documentId,
        revisionId: c.revisionId,publicationId: c.publicationId,contentHash: c.contentHash }));
      const probe = await this.request.read(this.request.scope.workspaceId,r => r.one("retrieval_projections",{ id: projectionId(generationId,manifest[i]!) }));
      const probeVector = probe?.[this.atlas.path];
      requireState(probeVector && await this.atlas.visible({ ...this.request.scope,members },probeVector,remaining()));
    }
  }
  private activateDocument(g: Generation,chunks: KnowledgeChunk[],p: Publication,doc: KnowledgeDocument,pin: AuthorisationWriteProof) {
    const { id: generationId,manifestHash } = g;
    return this.request.commit("retrieval-activate",{ generationId,manifestHash },[],pin,"updated",async r => {
      const current = await r.one("retrieval_generations",{ id: generationId,status: "waiting",manifestHash });
      const { d,pub } = await this.currentPublication(r,p,doc);
      const pointer = await r.one("retrieval_active",{ id: doc.id });
      requireState(current && d.value.searchableRevisionId === g.previousRevision && (pointer?.generationId ?? null) === g.previous);
      await this.complete(r,current,chunks);
      if (pointer) {
        const old = await r.one("retrieval_generations",{ id: pointer.generationId,status: "active" });
        requireState(old);
        await r.replace("retrieval_generations",old.id,old.revision,{ ...old,status: "retained" });
        await r.replace("retrieval_active",doc.id,pointer.revision,{ generationId });
      } else await r.insert("retrieval_active",{ id: doc.id,generationId });
      await moveServingPointer(r,this.target,generationId,this.request.clock.now().toISOString());
      await retainGeneration(r,doc.id,g.previousRevision,false);
      await r.replace("retrieval_generations",current.id,current.revision,{ ...current,status: "active" });
      await r.replace("knowledge_documents",doc.id,d.revision,{ value: { ...d.value,searchableRevisionId: current.revisionId } });
      await r.replace("knowledge_publications",p.id,pub.revision,{ title: pub.title,value: { ...pub.value,indexingStatus: "indexed",
        indexingAttempt: pub.value.indexingAttempt+1 } });
    });
  }
  private async manifestChunks(r: KnowledgeRows,g: Generation) {
    const rows = await r.list("retrieval_chunks",{ id: { $in: g.manifest } });
    const byId = new Map(rows.map(row => [row.id,row.value]));
    return g.manifest.map(id => { const chunk = byId.get(id); requireState(chunk); return chunk; });
  }
  private async activateMigration(migration: CorpusMigration,pin: AuthorisationWriteProof,remaining: () => number) {
    requireState(this.migrationAuthority);
    const ready = await this.request.retrievalTransaction("retrieval-migration-members",r => migrationCandidates(r,migration));
    if (!ready) return "updated" as const;
    for (const generation of ready) {
      const { document,chunks } = await this.request.retrievalTransaction("retrieval-migration-check",async r => ({
        document: await eligibleMember(r,generation),chunks: await this.manifestChunks(r,generation) }));
      await this.migrationAuthority(document);
      await this.authorizeDocument(document);
      await this.visible(generation,chunks,remaining);
    }
    remaining();
    const replacements = ready.map(g => g.id),at = this.request.clock.now().toISOString();
    return this.request.commit("retrieval-corpus-activate",{ migrationId: migration.id,replacements },[],pin,"updated",async r => {
      requireState(migration.previousDependency === this.request.dependencyRevision);
      const stored = await r.one("retrieval_migrations",{ id: migration.id,activatedAt: null,source: migration.source });
      const current = await migrationCandidates(r,migration);
      requireState(stored && current && same(current.map(g => g.id),replacements));
      for (const gen of current) {
        await eligibleMember(r,gen);
        await this.complete(r,gen,await this.manifestChunks(r,gen));
        const old = await r.one("retrieval_generations",{ id: gen.previous,status: "active" });
        const ptr = await r.one("retrieval_active",{ id: gen.documentId,generationId: gen.previous });
        requireState(old && ptr);
        await r.replace("retrieval_generations",old.id,old.revision,{ ...old,status: "retained" });
        await r.replace("retrieval_generations",gen.id,gen.revision,{ ...gen,status: "active" });
        await r.replace("retrieval_active",ptr.id,ptr.revision,{ generationId: gen.id });
      }
      await moveServingPointer(r,this.target,migration.id,at,migration.fromActivation);
      await r.replace("retrieval_migrations",stored.id,stored.revision,{ ...stored,activatedAt: at,
        activatedBy: this.request.actor.principalId,replacements });
    });
  }
  private async complete(r: KnowledgeRows,g: Generation,chunks: KnowledgeChunk[]) {
    requireState(same(g.manifest,chunks.map(c => c.id)) && g.manifestHash === fingerprint(chunks));
    const rows = (await r.list("retrieval_projections",{ generationId: g.id })).sort((a,b) => a.ordinal-b.ordinal);
    const evidence = await r.list("retrieval_chunks",{ id: { $in: g.manifest } });
    const canonical = new Map(evidence.map(e => [e.id,e.value]));
    requireState(rows.length === chunks.length && rows.every((row,i) => {
      const c = chunks[i]!;
      return same(canonical.get(c.id),c) && row.id === projectionId(g.id,c.id) && row.chunkId === c.id && row.ordinal === i &&
        row.collectionId === c.collectionId && row.documentId === c.documentId && row.revisionId === c.revisionId && row.publicationId === c.publicationId &&
        row.content === c.content && row.contentHash === c.contentHash && same(row.headingPath,c.headingPath) && row.title === c.metadata.title &&
        row.embeddingProfile === g.embedding && validVector(row[this.atlas.path],this.embeddings.configuration.dimensions) && row.vectorHash === fingerprint(row[this.atlas.path]);
    }));
    for (let i = 0; i < rows.length; i += embeddingV1.batchSize) {
      const batch = rows.slice(i,i+embeddingV1.batchSize),firstId = fingerprint([g.id,batch.map(row => row.chunkId)]);
      const id = batch[0]!.operationId;
      requireState(id === firstId || id === fingerprint([firstId,"operator-retry"]));
      const op = await r.one("retrieval_operations",{ id,generationId: g.id,state: "settled",profile: g.embedding });
      requireState(batch.every(row => row.operationId === id) && op && op.outputHash === fingerprint(batch.map(row => row.vectorHash)) &&
        same(op.inputs,batch.map(row => row.contentHash)));
    }
  }
}
