import { retrievalLimits } from "@agentcontext/domain";
import type { KnowledgeDocument } from "@agentcontext/domain";
import { KnowledgeRequest,KnowledgeRows,requireState,same } from "./knowledge-state";
import { fingerprint,type Row } from "./schema";

export type CorpusMigration = Row<"retrieval_migrations">;
type Member = CorpusMigration["members"][number];
export type ServingProfile = Pick<Row<"retrieval_serving">,"embedding"|"chunking">;
const workspace = "serving";
export const servingRow = (r: KnowledgeRows) => r.one("retrieval_serving",{ id: workspace });
export function compatible(a: ServingProfile,b: ServingProfile) { return a.embedding === b.embedding && a.chunking === b.chunking; }

async function sourceMembers(r: KnowledgeRows,head: ServingProfile): Promise<Member[]> {
  // Reading system membership here is confined to migration governance. Request search
  // always starts with the independently authorised M6.3 document and provenance set.
  const pointers = await r.list("retrieval_active",{},retrievalLimits.generations);
  const docs = await r.list("knowledge_documents",{ "value.status": { $ne: "archived" },
    $or: [{ "value.searchableRevisionId": { $ne: null } },{ "value.publishedRevisionId": { $ne: null } }] },retrievalLimits.generations);
  const byDoc = new Map(pointers.map(row => [row.id,row.generationId]));
  const active = await r.list("retrieval_generations",{ status: "active" },retrievalLimits.generations);
  const byGeneration = new Map(active.map(row => [row.id,row]));
  requireState(docs.length === byDoc.size && active.length === byDoc.size);
  return docs.map(({ value: doc }) => {
    const gen = byGeneration.get(byDoc.get(doc.id) ?? "");
    requireState(gen && compatible(gen,head) && gen.documentId === doc.id && gen.revisionId === doc.searchableRevisionId && gen.revisionId === doc.publishedRevisionId);
    return { documentId: doc.id,revisionId: gen.revisionId,publicationId: gen.publicationId,generationId: gen.id };
  }).sort((a,b) => a.documentId.localeCompare(b.documentId));
}

export async function prepareMigration(request: KnowledgeRequest,target: ServingProfile,authorize: () => Promise<void>) {
  const head = await request.retrievalTransaction("retrieval-serving-read",servingRow);
  if (!head || compatible(head,target)) return null;
  await authorize();
  return request.retrievalTransaction("retrieval-migration-prepare",async r => {
    const current = await servingRow(r);
    requireState(current && current.activationId === head.activationId);
    const members = await sourceMembers(r,current);
    const source = fingerprint(members);
    const id = fingerprint([r.scope,current.activationId,source,target,request.dependencyRevision,request.iamRevision,request.authorityRevision]);
    const existing = await r.one("retrieval_migrations",{ id });
    if (existing) return existing;
    await r.insert("retrieval_migrations",{ id,source,members,fromActivation: current.activationId,targetEmbedding: target.embedding,
      targetChunking: target.chunking,previousDependency: request.dependencyRevision,originalActor: request.actor.principalId,
      createdAt: request.clock.now().toISOString(),activatedAt: null,activatedBy: null,replacements: [] });
    const created = await r.one("retrieval_migrations",{ id });
    requireState(created);
    return created;
  });
}

export async function migrationCandidates(r: KnowledgeRows,migration: CorpusMigration) {
  const head = await servingRow(r);
  requireState(head?.activationId === migration.fromActivation && same(await sourceMembers(r,head),migration.members));
  const candidates = await r.list("retrieval_generations",{ status: "waiting",embedding: migration.targetEmbedding,chunking: migration.targetChunking,
    previous: { $in: migration.members.map(m => m.generationId) } },retrievalLimits.generations);
  const byOld = new Map(candidates.map(c => [c.previous,c]));
  requireState(candidates.length === byOld.size);
  if (byOld.size !== migration.members.length) return null;
  const ready = migration.members.map(m => {
    const g = byOld.get(m.generationId);
    requireState(g && g.documentId === m.documentId && g.revisionId === m.revisionId && g.publicationId === m.publicationId);
    return g;
  });
  requireState(ready.reduce((n,g) => n+g.manifest.length,0) <= retrievalLimits.members);
  return ready;
}

export async function eligibleMember(r: KnowledgeRows,g: Row<"retrieval_generations">): Promise<KnowledgeDocument> {
  const doc = await r.one("knowledge_documents",{ id: g.documentId });
  const collection = await r.one("knowledge_collections",{ id: g.collectionId,"value.status": "active" });
  const pub = await r.one("knowledge_publications",{ id: g.publicationId,"value.status": "published","value.revisionId": g.revisionId });
  const review = await r.one("knowledge_reviews",{ "value.documentId": g.documentId,"value.revisionId": g.revisionId,"value.status": "published" });
  requireState(doc && doc.value.status !== "archived" && collection && doc.value.collectionId === g.collectionId &&
    doc.value.searchableRevisionId === g.revisionId && doc.value.publishedRevisionId === g.revisionId && pub?.value.documentId === g.documentId && review &&
    await r.one("knowledge_approvals",{ reviewId: review.id,"value.reviewerId": pub.value.approvedBy,invalidatedAt: null }));
  return doc.value;
}

export async function moveServingPointer(r: KnowledgeRows,target: ServingProfile,id: string,time: string,expected?: string) {
  const head = await servingRow(r);
  if (expected) requireState(head?.activationId === expected);
  else requireState(!head || compatible(head,target));
  const next = { ...target,activationId: id,changedAt: time };
  if (head) await r.replace("retrieval_serving",workspace,head.revision,next);
  else await r.insert("retrieval_serving",{ id: workspace,...next });
}
