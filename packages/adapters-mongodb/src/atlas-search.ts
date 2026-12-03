import type { Db, Document, SearchIndexDescription } from "mongodb";
import { embeddingV1,retrievalLimits,validVector,type EmbeddingConfiguration } from "@agentcontext/domain";
import type { SearchProvider,SearchScope } from "@agentcontext/ports";
import { fingerprint } from "./schema";
import { digestText,requireState,same } from "./knowledge-state";
import { safe } from "./errors";

export const lexicalIndex = "ac_lexical_v1";
export const vectorIndex = "ac_vector_1536_v1";
const filterFields = ["organisationId","workspaceId","generationId","id","embeddingProfile"];
const textField = { type: "string",indexOptions: "offsets",store: false,norms: "include" };
function indexDefinitions(configuration: EmbeddingConfiguration,vectorName: string,path: string): (SearchIndexDescription & { name: string })[] {
  return [
  { name: lexicalIndex,type: "search",definition: { analyzer: "lucene.standard",mappings: { dynamic: false,
    fields: { ...Object.fromEntries(filterFields.map(f => [f,{ type: "token" }])),content: textField,
      title: textField,headingPath: textField } } } },
  { name: vectorName,type: "vectorSearch",definition: { fields: [
    { type: "vector",path,numDimensions: configuration.dimensions,similarity: "cosine" },
    ...filterFields.map(path => ({ type: "filter",path })) ] } }
];
}
export const projectionId = (generationId: string,chunkId: string) => fingerprint([generationId,chunkId]);
function predicates(scope: SearchScope,embeddingProfile: string) {
  const generations = [...new Set(scope.members.map(m => m.generationId))];
  requireState(scope.organisationId && scope.workspaceId && generations.length <= retrievalLimits.generations &&
    scope.members.length && scope.members.length <= retrievalLimits.members);
  return { organisationId: scope.organisationId,workspaceId: scope.workspaceId,embeddingProfile,
    generationId: { $in: generations },id: { $in: scope.members.map(m => projectionId(m.generationId,m.chunkId)) } };
}
function lexicalFilter(scope: SearchScope,profile: string) {
  return Object.entries(predicates(scope,profile)).map(([path,value]) => typeof value === "string" ?
    { equals: { path,value } } : { in: { path,value: value.$in } });
}
export class AtlasSearch implements SearchProvider {
  private readonly rows;
  readonly path: "vector" | "compactVector";
  readonly vectorName: string;
  private readonly indexes;
  constructor(db: Db,readonly configuration: EmbeddingConfiguration = embeddingV1) {
    this.rows = db.collection("retrieval_projections");
    this.path = configuration.version === embeddingV1.version ? "vector" : "compactVector";
    this.vectorName = configuration.version === embeddingV1.version ? vectorIndex : "ac_vector_1024_v1";
    this.indexes = indexDefinitions(configuration,this.vectorName,this.path);
  }
  async provision() {
    const names = (await this.rows.listSearchIndexes().toArray()).map(i => i.name);
    for (const index of this.indexes) if (!names.includes(index.name)) await this.rows.createSearchIndex(index);
  }
  async ready(timeoutMs: number = retrievalLimits.timeoutMs,lexicalOnly = false) {
    const rows: Document[] = await safe(() => this.rows.listSearchIndexes({ timeoutMS: Math.max(1,Math.floor(timeoutMs)) }).toArray());
    return this.indexes.filter(index => !lexicalOnly || index.name === lexicalIndex).every(expected => rows.some(i => i.name === expected.name && i.status === "READY" && i.queryable === true &&
      same(i.latestDefinition,expected.definition)));
  }
  private async hits(stage: Document, scope: SearchScope, limit: number, timeoutMs: number, vector: boolean) {
    requireState(Number.isInteger(limit) && limit > 0 && limit <= 64 && Number.isFinite(timeoutMs) && timeoutMs >= 1);
    const rows = await safe(() => this.rows.aggregate([stage,{ $project: { _id: 0,id: 1,chunkId: 1,generationId: 1,
      organisationId: 1,workspaceId: 1,collectionId: 1,documentId: 1,revisionId: 1,publicationId: 1,content: 1,contentHash: 1,embeddingProfile: 1,
      score: { $meta: vector ? "vectorSearchScore" : "searchScore" } } },{ $sort: { score: -1,id: 1 } },{ $limit: limit }],
    { readConcern: { level: "local" },maxTimeMS: Math.ceil(timeoutMs),timeoutMS: Math.ceil(timeoutMs) }).toArray());
    const allowed = new Map(scope.members.map(m => [projectionId(m.generationId,m.chunkId),m]));
    return rows.map(r => {
      const member = allowed.get(r.id);
      requireState(member && r.organisationId === scope.organisationId && r.workspaceId === scope.workspaceId &&
        typeof r.content === "string" && digestText(r.content) === member.contentHash && r.embeddingProfile === this.configuration.version && Object.entries(member).every(([key,value]) => r[key] === value) && Number.isFinite(r.score));
      return { chunkId: String(r.chunkId),generationId: String(r.generationId),score: Number(r.score) };
    });
  }
  async lexical(scope: SearchScope,query: string,limit: number,timeoutMs: number) {
    const started = performance.now();
    requireState(await this.ready(timeoutMs,true));
    timeoutMs -= performance.now()-started;
    return this.hits({ $search: { index: lexicalIndex,compound: { filter: lexicalFilter(scope,this.configuration.version),minimumShouldMatch: 1,
      should: [["content",1],["title",2],["headingPath",1.5]].map(([path,value]) => ({ text: { path,query,score: { boost: { value } } } })) } } },
    scope,limit,timeoutMs,false);
  }
  async vector(scope: SearchScope,vector: number[],limit: number,timeoutMs: number) {
    const started = performance.now();
    requireState(await this.ready(timeoutMs));
    timeoutMs -= performance.now()-started;
    requireState(validVector(vector,this.configuration.dimensions));
    return this.hits({ $vectorSearch: { index: this.vectorName,path: this.path,queryVector: vector,
      limit,numCandidates: limit*retrievalLimits.annMultiplier,filter: predicates(scope,this.configuration.version) } },scope,limit,timeoutMs,true);
  }
  async visible(scope: SearchScope,probe: number[],timeoutMs: number) {
    const limit = scope.members.length;
    const lexical = await this.hits({ $search: { index: lexicalIndex,compound: { filter: lexicalFilter(scope,this.configuration.version) } } },scope,limit,timeoutMs,false);
    const vector = await this.hits({ $vectorSearch: { index: this.vectorName,path: this.path,queryVector: probe,exact: true,
      limit,filter: predicates(scope,this.configuration.version) } },scope,limit,timeoutMs,true);
    return [lexical,vector].every(hits => new Set(hits.map(h => h.chunkId)).size === limit);
  }
}
