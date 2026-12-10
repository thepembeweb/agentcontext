import type { AuditEvent, DocumentRevision, KnowledgeCollection, KnowledgeDocument, QuickNote } from "@agentcontext/domain";
import type { AuthorisationWriteProof as Proof, Clock, KnowledgeReader, KnowledgeTransactions } from "@agentcontext/ports";
import { KnowledgeRequest, KnowledgeRows, digestText, requireState, retainGeneration, same } from "./knowledge-state";

export async function installDraft(r: KnowledgeRows, document: KnowledgeDocument, revision: DocumentRevision, author: string) {
  const collection = await r.one("knowledge_collections",{ id: document.collectionId });
  requireState(collection?.value.status === "active" && document.organisationId === r.scope.organisationId &&
    document.status === "draft" && !document.archivedAt && !document.publishedRevisionId && !document.searchableRevisionId &&
    document.currentDraftRevisionId === revision.id && revision.parentRevisionId === null && revision.revisionNumber === 1 &&
    revision.createdBy === author && document.createdBy === author && revision.documentId === document.id &&
    digestText(revision.markdown) === revision.contentHash);
  await r.insert("knowledge_documents",{ id: document.id,value: document });
  await r.insert("knowledge_revisions",{ id: revision.id,value: revision });
}
async function closeOpenReviews(r: KnowledgeRows, documentId: string, status: "superseded" | "archived") {
  const reviews = await r.list("knowledge_reviews",{ "value.documentId": documentId,"value.status": { $in: ["awaiting-review","approved","changes-requested"] } });
  for (const row of reviews) await r.replace("knowledge_reviews",row.id,row.revision,{ ...row, value: { ...row.value,status,version: row.value.version+1 } });
}

export class MongoKnowledgeDocuments implements KnowledgeReader, KnowledgeTransactions {
  constructor(private readonly request: KnowledgeRequest) {}
  findCollection(ws: string, id: string) { return this.request.read(ws,async r => (await r.one("knowledge_collections",{ id }))?.value ?? null); }
  findDocument(ws: string, id: string) { return this.request.read(ws,async r => (await r.one("knowledge_documents",{ id }))?.value ?? null); }
  findQuickNote(ws: string, id: string) { return this.request.read(ws,async r => (await r.one("knowledge_notes",{ id }))?.value ?? null); }
  listCollections(ws: string) { return this.request.read(ws,async r => (await r.list("knowledge_collections",{})).map(v => v.value)); }
  listDocuments(ws: string) { return this.request.read(ws,async r => (await r.list("knowledge_documents",{})).map(v => v.value)); }
  listQuickNotes(ws: string) { return this.request.read(ws,async r => (await r.list("knowledge_notes",{})).map(v => v.value)); }
  listRevisions(ws: string, documentId: string) { return this.request.read(ws,async r =>
    (await r.list("knowledge_revisions",{ "value.documentId": documentId })).map(v => v.value).sort((a,b) => a.revisionNumber-b.revisionNumber)); }

  createCollection(value: KnowledgeCollection, audit: AuditEvent, proof: Proof) {
    return this.request.commit("collection-create",value,[audit],proof,"created",async (r,v) => {
      requireState(v.status === "active" && v.createdBy === this.request.actor.principalId);
      await r.insert("knowledge_collections",{ id: v.id,value: v,nameKey: v.name.toLowerCase() });
    },{ id: value.id,value });
  }
  updateCollection(previous: KnowledgeCollection, updated: KnowledgeCollection, audit: AuditEvent, proof: Proof) {
    return this.request.commit("collection-update",{ previous,updated },[audit],proof,"updated",async (r,c) => {
      requireState(c.previous.status === "active" && c.previous.createdBy === c.updated.createdBy && c.previous.createdAt === c.updated.createdAt);
      await r.change("knowledge_collections",c.previous,c.updated,{ nameKey: c.updated.name.toLowerCase() });
    });
  }
  createQuickNote(note: QuickNote, audit: AuditEvent, proof: Proof) {
    return this.request.commit("note-create",note,[audit],proof,"created",async (r,v) => {
      requireState(v.status === "active" && v.version === 1 && v.createdBy === this.request.actor.principalId);
      await r.insert("knowledge_notes",{ id: v.id,value: v });
    },{ id: note.id,value: note });
  }
  updateQuickNote(previous: QuickNote, updated: QuickNote, audit: AuditEvent, proof: Proof) {
    return this.request.commit("note-update",{ previous,updated },[audit],proof,"updated",async (r,c) => {
      requireState(c.previous.status === "active" && c.updated.version === c.previous.version+1 &&
        c.updated.createdBy === c.previous.createdBy && c.updated.createdAt === c.previous.createdAt);
      await r.change("knowledge_notes",c.previous,c.updated);
    });
  }
  createDocumentDraft(document: KnowledgeDocument, revision: DocumentRevision, audit: readonly AuditEvent[], proof: Proof,
    _clock: Clock, sourceNote?: QuickNote) {
    return this.request.commit("draft-create",{ document,revision,sourceNote },audit,proof,"created",async (r,c) => {
      requireState(!c.document.refinerySource && c.revision.provenance.length === 0);
      if (c.sourceNote) {
        const note = (await r.one("knowledge_notes",{ id: c.sourceNote.id }))?.value;
        requireState(note && same(note,c.sourceNote) && note.status === "active" && c.revision.markdown === note.content &&
          same(c.document.sourceNote,{ id: note.id,version: note.version }));
      } else requireState(c.document.sourceNote === null);
      await installDraft(r,c.document,c.revision,this.request.actor.principalId);
    },{ id: document.id,value: document });
  }
  saveDocument(previous: KnowledgeDocument, updated: KnowledgeDocument, next: DocumentRevision, audit: readonly AuditEvent[], proof: Proof) {
    return this.request.commit("draft-save",{ previous,updated,next },audit,proof,"updated",async (r,c) => {
      const collection = await r.one("knowledge_collections",{ id: c.previous.collectionId });
      const parent = await r.one("knowledge_revisions",{ id: c.previous.currentDraftRevisionId,"value.documentId": c.previous.id });
      requireState(collection?.value.status === "active" && c.previous.status !== "archived" && parent &&
        c.updated.status === "draft" && c.updated.currentDraftRevisionId === c.next.id && c.next.parentRevisionId === parent.id &&
        c.next.documentId === c.previous.id && c.next.revisionNumber === parent.value.revisionNumber+1 &&
        c.next.createdBy === this.request.actor.principalId && digestText(c.next.markdown) === c.next.contentHash);
      for (const k of ["createdBy","createdAt","collectionId","sourceNote","refinerySource","publishedRevisionId","searchableRevisionId","archivedAt"] as const)
        requireState(same(c.previous[k],c.updated[k]));
      if (!same(parent.value.provenance,c.next.provenance)) {
        const restored = await r.list("knowledge_revisions",{ "value.documentId": c.previous.id,"value.contentHash": c.next.contentHash });
        requireState(restored.some(row => row.value.markdown === c.next.markdown && same(row.value.provenance,c.next.provenance)));
      }
      await r.change("knowledge_documents",c.previous,c.updated);
      await r.insert("knowledge_revisions",{ id: c.next.id,value: c.next });
      await closeOpenReviews(r,c.previous.id,"superseded");
    });
  }
  archiveDocument(previous: KnowledgeDocument, updated: KnowledgeDocument, audit: AuditEvent, proof: Proof) {
    return this.request.commit("document-archive",{ previous,updated },[audit],proof,"updated",async (r,c) => {
      requireState(c.previous.status !== "archived" && c.updated.status === "archived" && c.updated.archivedAt &&
        same(c.previous,{ ...c.updated,status: c.previous.status,archivedAt: c.previous.archivedAt,updatedAt: c.previous.updatedAt }) &&
        (await r.one("knowledge_collections",{ id: c.previous.collectionId }))?.value.status === "active");
      await r.change("knowledge_documents",c.previous,c.updated);
      await closeOpenReviews(r,c.previous.id,"archived");
      await retainGeneration(r,c.previous.id,c.previous.searchableRevisionId);
      for (const row of await r.list("knowledge_publications",{ "value.documentId": c.previous.id,"value.status": "published" }))
        await r.replace("knowledge_publications",row.id,row.revision,{ title: row.title,value: { ...row.value,status: "archived" } });
    });
  }
}
