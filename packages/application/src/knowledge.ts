import type { DocumentRevision, KnowledgeCollection, KnowledgeDocument, QuickNote, Permission } from "@agentcontext/domain";
import type { AuthorisationService, AuthorisationWriteProof, Clock, IdGenerator, KnowledgeReader, KnowledgeTransactions, PlatformWriteResult, ResourceScope } from "@agentcontext/ports";
import { AuthorisationStateChangedError } from "./authorisation";
import type { AuditInput, AuditService } from "./audit";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";

type Metadata = { name: string; description: string; tags: string[] };
type CollectionMetadata = Metadata & { reviewIntervalDays: number | null };
type DocumentInput = {
  title: string; slug: string; description: string; tags: string[]; markdown: string; changeSummary: string;
};
type NoteInput = { title: string; content: string; tags: string[] };

async function contentHash(markdown: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(markdown));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class KnowledgeService {
  constructor(private readonly deps: {
    reader: KnowledgeReader; transactions: KnowledgeTransactions; authorisation: AuthorisationService;
    clock: Clock; ids: IdGenerator; audit: AuditService;
    provenance: {
      filterDocumentProvenance(actor: RequestActor, workspaceId: string, documents: readonly KnowledgeDocument[]): Promise<{
        documents: readonly KnowledgeDocument[]; accessRevision: number; validUntil: number | null;
      }>;
    };
  }) {}

  async listQuickNotes(actor: RequestActor, workspaceId: string): Promise<readonly QuickNote[]> {
    await this.scope(actor, workspaceId);
    const items = await this.deps.reader.listQuickNotes(workspaceId);
    return this.filter(actor, workspaceId, items, items.map((item) => this.noteScope(item)));
  }

  async getQuickNote(actor: RequestActor, workspaceId: string, noteId: string): Promise<QuickNote> {
    await this.scope(actor, workspaceId);
    const note = await this.note(workspaceId, noteId);
    await this.authorise(actor, workspaceId, "knowledge:read", this.noteScope(note));
    return note;
  }

  async createQuickNote(actor: RequestActor, workspaceId: string, input: NoteInput): Promise<QuickNote> {
    this.validateNote(input);
    const proof = await this.deps.authorisation.requireForWrite({ ...actor, workspaceId, action: "knowledge:create" });
    const now = this.deps.clock.now().toISOString();
    const note: QuickNote = {
      id: this.deps.ids.next("note"), workspaceId, title: input.title.trim(), content: input.content,
      tags: [...input.tags], createdBy: actor.principalId, createdAt: now, updatedAt: now, status: "active", version: 1
    };
    this.check(await this.deps.transactions.createQuickNote(note,
      this.event(actor, workspaceId, "quick-note:create", "quick-note", note.id), proof, this.deps.clock), "created");
    return note;
  }

  async updateQuickNote(actor: RequestActor, workspaceId: string, noteId: string,
    input: NoteInput & { expectedVersion: number }): Promise<QuickNote> {
    this.validateNote(input);
    await this.scope(actor, workspaceId, "knowledge:update");
    const previous = await this.note(workspaceId, noteId);
    const proof = this.combineProofs(
      await this.authoriseWrite(actor, workspaceId, "knowledge:update", this.noteScope(previous)),
      await this.authoriseWrite(actor, workspaceId, "knowledge:read", this.noteScope(previous))
    );
    if (previous.version !== input.expectedVersion) throw new PlatformConflictError("Note changed; reload before saving");
    const updated: QuickNote = { ...previous, title: input.title.trim(), content: input.content, tags: [...input.tags],
      version: previous.version + 1, updatedAt: this.deps.clock.now().toISOString() };
    this.check(await this.deps.transactions.updateQuickNote(previous, updated,
      this.event(actor, workspaceId, "quick-note:update", "quick-note", noteId), proof, this.deps.clock), "updated");
    return updated;
  }

  async archiveQuickNote(actor: RequestActor, workspaceId: string, noteId: string, expectedVersion: number): Promise<QuickNote> {
    await this.scope(actor, workspaceId, "knowledge:delete");
    const previous = await this.note(workspaceId, noteId);
    const proof = this.combineProofs(
      await this.authoriseWrite(actor, workspaceId, "knowledge:delete", this.noteScope(previous)),
      await this.authoriseWrite(actor, workspaceId, "knowledge:read", this.noteScope(previous))
    );
    if (previous.version !== expectedVersion) throw new PlatformConflictError("Note changed; reload before archiving");
    const updated: QuickNote = { ...previous, status: "archived", version: previous.version + 1,
      updatedAt: this.deps.clock.now().toISOString() };
    this.check(await this.deps.transactions.updateQuickNote(previous, updated,
      this.event(actor, workspaceId, "quick-note:archive", "quick-note", noteId), proof, this.deps.clock), "updated");
    return updated;
  }

  async promoteQuickNote(actor: RequestActor, workspaceId: string, noteId: string,
    input: { collectionId: string; slug: string; expectedVersion: number }): Promise<KnowledgeDocument> {
    await this.scope(actor, workspaceId);
    const note = await this.note(workspaceId, noteId);
    const proof = await this.authoriseWrite(actor, workspaceId, "knowledge:read", this.noteScope(note));
    if (note.version !== input.expectedVersion || note.status !== "active") throw new PlatformConflictError("Note changed or is archived");
    return this.createDraft(actor, workspaceId, {
      collectionId: input.collectionId, title: note.title, slug: input.slug, description: "", tags: note.tags,
      markdown: note.content, changeSummary: `Promoted from quick note ${note.id} (version ${note.version})`
    }, { note, proof });
  }

  async listCollections(actor: RequestActor, workspaceId: string): Promise<readonly KnowledgeCollection[]> {
    await this.scope(actor, workspaceId);
    const items = await this.deps.reader.listCollections(workspaceId);
    return this.filter(actor, workspaceId, items, items.map((item) => this.collectionScope(item)));
  }

  async getCollection(actor: RequestActor, workspaceId: string, collectionId: string): Promise<KnowledgeCollection> {
    await this.scope(actor, workspaceId);
    const collection = await this.collection(workspaceId, collectionId);
    await this.authorise(actor, workspaceId, "knowledge:read", this.collectionScope(collection));
    return collection;
  }

  async createCollection(actor: RequestActor, workspaceId: string, input: CollectionMetadata): Promise<KnowledgeCollection> {
    this.validateMetadata(input.name, input.description, input.tags, 100);
    this.validateReviewInterval(input.reviewIntervalDays);
    const access = await this.deps.authorisation.requireForWrite({ ...actor, workspaceId, action: "knowledge:create" });
    const now = this.deps.clock.now().toISOString();
    const collection: KnowledgeCollection = {
      id: this.deps.ids.next("collection"), organisationId: actor.organisationId, workspaceId,
      name: input.name.trim(), description: input.description, tags: [...input.tags], status: "active",
      reviewIntervalDays: input.reviewIntervalDays,
      createdBy: actor.principalId, createdAt: now, updatedAt: now
    };
    this.check(await this.deps.transactions.createCollection(collection,
      this.event(actor, workspaceId, "knowledge-collection:create", "knowledge-collection", collection.id), access, this.deps.clock), "created");
    return collection;
  }

  async updateCollection(actor: RequestActor, workspaceId: string, collectionId: string, input: CollectionMetadata): Promise<KnowledgeCollection> {
    this.validateMetadata(input.name, input.description, input.tags, 100);
    this.validateReviewInterval(input.reviewIntervalDays);
    await this.scope(actor, workspaceId, "knowledge:update");
    const previous = await this.collection(workspaceId, collectionId);
    const access = await this.authoriseWrite(actor, workspaceId, "knowledge:update", this.collectionScope(previous));
    const updated = { ...previous, name: input.name.trim(), description: input.description, tags: [...input.tags],
      reviewIntervalDays: input.reviewIntervalDays,
      updatedAt: this.deps.clock.now().toISOString() };
    this.check(await this.deps.transactions.updateCollection(previous, updated,
      this.event(actor, workspaceId, "knowledge-collection:update", "knowledge-collection", collectionId), access, this.deps.clock), "updated");
    return updated;
  }

  async archiveCollection(actor: RequestActor, workspaceId: string, collectionId: string): Promise<KnowledgeCollection> {
    await this.scope(actor, workspaceId, "knowledge:delete");
    const previous = await this.collection(workspaceId, collectionId);
    const access = await this.authoriseWrite(actor, workspaceId, "knowledge:delete", this.collectionScope(previous));
    const updated: KnowledgeCollection = { ...previous, status: "archived", updatedAt: this.deps.clock.now().toISOString() };
    this.check(await this.deps.transactions.updateCollection(previous, updated,
      this.event(actor, workspaceId, "knowledge-collection:archive", "knowledge-collection", collectionId), access, this.deps.clock), "updated");
    return updated;
  }

  async listDocuments(actor: RequestActor, workspaceId: string): Promise<readonly KnowledgeDocument[]> {
    return (await this.retrievalSnapshot(actor, workspaceId)).documents;
  }

  async retrievalSnapshot(actor: RequestActor, workspaceId: string): Promise<{
    documents: readonly KnowledgeDocument[];
    accessRevision: number;
    validUntil: number | null;
  }> {
    const scopeRevision = await this.scope(actor, workspaceId);
    const snapshot = await this.accessibleDocumentSnapshot(actor, workspaceId);
    if (scopeRevision !== snapshot.accessRevision) throw new AuthorisationStateChangedError();
    return snapshot;
  }

  async currentAccessRevision(actor: RequestActor, workspaceId: string): Promise<number> {
    return this.scope(actor, workspaceId);
  }

  /** Non-auditing read-access preview; a denied principal yields an empty list. */
  async previewAccessibleDocuments(actor: RequestActor, workspaceId: string): Promise<readonly KnowledgeDocument[]> {
    return (await this.previewAccessibleDocumentSnapshot(actor, workspaceId)).documents;
  }

  async previewAccessibleDocumentSnapshot(actor: RequestActor, workspaceId: string): Promise<{
    documents: readonly KnowledgeDocument[];
    accessRevision: number;
    validUntil: number | null;
  }> {
    return this.accessibleDocumentSnapshot(actor, workspaceId);
  }

  /**
   * Targeted provenance authorisation for one document, reporting the earliest applicable
   * originating grant deadline so publication-time proofs can enforce provenance expiry at commit.
   */
  async documentProvenanceValidity(actor: RequestActor, workspaceId: string, document: KnowledgeDocument): Promise<{
    accessible: boolean;
    accessRevision: number;
    validUntil: number | null;
  }> {
    const checked = await this.deps.provenance.filterDocumentProvenance(actor, workspaceId, [document]);
    return {
      accessible: checked.documents.some((item) => item.id === document.id),
      accessRevision: checked.accessRevision,
      validUntil: checked.validUntil
    };
  }

  private async accessibleDocumentSnapshot(actor: RequestActor, workspaceId: string): Promise<{
    documents: readonly KnowledgeDocument[];
    accessRevision: number;
    validUntil: number | null;
  }> {
    const items = await this.deps.reader.listDocuments(workspaceId);
    const collections = await this.deps.reader.listCollections(workspaceId);
    const notes = await this.deps.reader.listQuickNotes(workspaceId);
    const valid = items.filter((item) => collections.some((collection) => collection.id === item.collectionId &&
      collection.workspaceId === item.workspaceId && collection.organisationId === item.organisationId) &&
      (!item.sourceNote || notes.some((note) => note.id === item.sourceNote?.id && note.workspaceId === item.workspaceId)));
    const checked = await this.filterWithRevision(actor, workspaceId, valid, valid.map((item) => this.documentScope(item)));
    const provenanceChecked = await this.deps.provenance.filterDocumentProvenance(actor, workspaceId, checked.items);
    if (provenanceChecked.accessRevision !== checked.revision) throw new AuthorisationStateChangedError();
    return { documents: provenanceChecked.documents, accessRevision: provenanceChecked.accessRevision,
      validUntil: provenanceChecked.validUntil };
  }

  async getDocument(actor: RequestActor, workspaceId: string, documentId: string): Promise<KnowledgeDocument> {
    const initialRevision = await this.scope(actor, workspaceId);
    const document = await this.document(workspaceId, documentId);
    const documentRevision = await this.authorise(actor, workspaceId, "knowledge:read", this.documentScope(document));
    const provenanceChecked = await this.deps.provenance.filterDocumentProvenance(actor, workspaceId, [document]);
    const currentRevision = await this.scope(actor, workspaceId);
    if (documentRevision !== initialRevision || provenanceChecked.accessRevision !== initialRevision ||
        currentRevision !== initialRevision) throw new AuthorisationStateChangedError();
    if (!provenanceChecked.documents.some((item) => item.id === document.id)) {
      throw new PlatformNotFoundError("Document not found");
    }
    return document;
  }

  async revisions(actor: RequestActor, workspaceId: string, documentId: string): Promise<readonly DocumentRevision[]> {
    await this.getDocument(actor, workspaceId, documentId);
    const revisions = await this.deps.reader.listRevisions(workspaceId, documentId);
    await this.getDocument(actor, workspaceId, documentId);
    return revisions;
  }

  async createDocument(actor: RequestActor, workspaceId: string, input: DocumentInput & { collectionId: string }): Promise<KnowledgeDocument> {
    return this.createDraft(actor, workspaceId, input);
  }

  private async createDraft(actor: RequestActor, workspaceId: string, input: DocumentInput & { collectionId: string },
    source?: { note: QuickNote; proof: AuthorisationWriteProof }): Promise<KnowledgeDocument> {
    this.validateDocument(input);
    const first = await this.deps.authorisation.require({ ...actor, workspaceId, action: "knowledge:create" });
    const collection = await this.collection(workspaceId, input.collectionId);
    let access = await this.authoriseWrite(actor, workspaceId, "knowledge:update", this.collectionScope(collection));
    if (first !== access.revision) throw new AuthorisationStateChangedError();
    const now = this.deps.clock.now().toISOString();
    const id = this.deps.ids.next("document");
    const revisionId = this.deps.ids.next("revision");
    const document: KnowledgeDocument = {
      id, organisationId: actor.organisationId, workspaceId, collectionId: collection.id,
      title: input.title.trim(), slug: input.slug, description: input.description, tags: [...input.tags],
      status: "draft", currentDraftRevisionId: revisionId, publishedRevisionId: null, searchableRevisionId: null,
      sourceNote: source ? { id: source.note.id, version: source.note.version } : null,
      refinerySource: null,
      createdBy: actor.principalId, createdAt: now, updatedAt: now, archivedAt: null
    };
    const revision: DocumentRevision = {
      id: revisionId, documentId: id, workspaceId, revisionNumber: 1, parentRevisionId: null,
      markdown: input.markdown, contentHash: await contentHash(input.markdown), changeSummary: input.changeSummary,
      provenance: [], createdBy: actor.principalId, createdAt: now
    };
    if (access.revision !== await this.deps.authorisation.require({ ...actor, workspaceId, action: "knowledge:create" })) {
      throw new AuthorisationStateChangedError();
    }
    const refreshed = await this.authoriseWrite(actor, workspaceId, "knowledge:update", this.collectionScope(collection));
    if (access.revision !== refreshed.revision) throw new AuthorisationStateChangedError();
    access = refreshed;
    if (source) {
      const noteProof = await this.authoriseWrite(actor, workspaceId, "knowledge:read", this.noteScope(source.note));
      access = this.combineProofs(access, source.proof, noteProof);
    }
    this.check(await this.deps.transactions.createDocumentDraft(document, revision, [
      this.event(actor, workspaceId, "knowledge-document:create", "knowledge-document", id),
      this.event(actor, workspaceId, "knowledge-revision:create", "knowledge-revision", revisionId),
      ...(source ? [this.event(actor, workspaceId, "quick-note:promote", "quick-note", source.note.id)] : [])
    ], access, this.deps.clock, source?.note), "created");
    return document;
  }

  async saveDocument(actor: RequestActor, workspaceId: string, documentId: string,
    input: DocumentInput & { expectedRevisionId: string }): Promise<KnowledgeDocument> {
    return this.save(actor, workspaceId, documentId, input);
  }

  private async save(actor: RequestActor, workspaceId: string, documentId: string,
    input: DocumentInput & { expectedRevisionId: string }, restoredProvenance?: DocumentRevision["provenance"]): Promise<KnowledgeDocument> {
    this.validateDocument(input);
    await this.scope(actor, workspaceId, "knowledge:update");
    const previous = await this.document(workspaceId, documentId);
    let access = await this.documentWriteProof(actor, workspaceId, "knowledge:update", previous);
    if (previous.currentDraftRevisionId !== input.expectedRevisionId) throw new PlatformConflictError("Draft changed; reload before saving");
    const parent = (await this.deps.reader.listRevisions(workspaceId, documentId))
      .find((revision) => revision.id === input.expectedRevisionId);
    if (!parent) throw new PlatformConflictError("Current draft is missing");
    const now = this.deps.clock.now().toISOString();
    const revisionId = this.deps.ids.next("revision");
    const updated: KnowledgeDocument = { ...previous, title: input.title.trim(), slug: input.slug,
      description: input.description, tags: [...input.tags], status: "draft", currentDraftRevisionId: revisionId, updatedAt: now };
    const revision: DocumentRevision = {
      id: revisionId, documentId, workspaceId, revisionNumber: parent.revisionNumber + 1, parentRevisionId: parent.id,
      markdown: input.markdown, contentHash: await contentHash(input.markdown), changeSummary: input.changeSummary,
      provenance: (restoredProvenance ?? parent.provenance).map((entry) => ({ ...entry })), createdBy: actor.principalId, createdAt: now
    };
    const refreshed = await this.documentWriteProof(actor, workspaceId, "knowledge:update", previous);
    if (access.revision !== refreshed.revision) throw new AuthorisationStateChangedError();
    access = refreshed;
    this.check(await this.deps.transactions.saveDocument(previous, updated, revision,
      [this.event(actor, workspaceId, "knowledge-revision:create", "knowledge-revision", revisionId)], access, this.deps.clock), "updated");
    return updated;
  }

  async restoreDocument(actor: RequestActor, workspaceId: string, documentId: string,
    input: { expectedRevisionId: string; revisionId: string; changeSummary: string }): Promise<KnowledgeDocument> {
    const document = await this.getDocument(actor, workspaceId, documentId);
    const revision = (await this.revisions(actor, workspaceId, documentId)).find((item) => item.id === input.revisionId);
    if (!revision) throw new PlatformNotFoundError("Revision not found");
    return this.save(actor, workspaceId, documentId, {
      title: document.title, slug: document.slug, description: document.description, tags: document.tags,
      markdown: revision.markdown, changeSummary: input.changeSummary, expectedRevisionId: input.expectedRevisionId
    }, revision.provenance);
  }

  async archiveDocument(actor: RequestActor, workspaceId: string, documentId: string, expectedRevisionId: string): Promise<KnowledgeDocument> {
    await this.scope(actor, workspaceId, "knowledge:delete");
    const previous = await this.document(workspaceId, documentId);
    const access = await this.documentWriteProof(actor, workspaceId, "knowledge:delete", previous);
    if (previous.currentDraftRevisionId !== expectedRevisionId) throw new PlatformConflictError("Draft changed; reload before archiving");
    const now = this.deps.clock.now().toISOString();
    const updated: KnowledgeDocument = { ...previous, status: "archived", archivedAt: now, updatedAt: now };
    this.check(await this.deps.transactions.archiveDocument(previous, updated,
      this.event(actor, workspaceId, "knowledge-document:archive", "knowledge-document", documentId), access, this.deps.clock), "updated");
    return updated;
  }

  private async collection(workspaceId: string, id: string): Promise<KnowledgeCollection> {
    const item = await this.deps.reader.findCollection(workspaceId, id);
    if (!item) throw new PlatformNotFoundError("Collection not found");
    return item;
  }

  private async document(workspaceId: string, id: string): Promise<KnowledgeDocument> {
    const item = await this.deps.reader.findDocument(workspaceId, id);
    if (!item) throw new PlatformNotFoundError("Document not found");
    const parent = await this.collection(workspaceId, item.collectionId);
    if (parent.workspaceId !== item.workspaceId || parent.organisationId !== item.organisationId) {
      throw new PlatformNotFoundError("Document not found");
    }
    if (item.sourceNote && !await this.deps.reader.findQuickNote(workspaceId, item.sourceNote.id)) {
      throw new PlatformNotFoundError("Document not found");
    }
    return item;
  }

  private async note(workspaceId: string, id: string): Promise<QuickNote> {
    const item = await this.deps.reader.findQuickNote(workspaceId, id);
    if (!item) throw new PlatformNotFoundError("Quick note not found");
    return item;
  }

  async citationReadProof(actor: RequestActor, workspaceId: string, documentId: string): Promise<AuthorisationWriteProof> {
    const document = await this.getDocument(actor, workspaceId, documentId);
    const proof = await this.authoriseWrite(actor, workspaceId, "knowledge:read", this.documentScope(document));
    const provenance = await this.documentProvenanceValidity(actor, workspaceId, document);
    if (!provenance.accessible || provenance.accessRevision !== proof.revision) throw new AuthorisationStateChangedError();
    return this.combineProofs(proof, { ...proof, validUntil: provenance.validUntil });
  }

  private noteScope(item: QuickNote): ResourceScope {
    return { resource: { id: item.id, workspaceId: item.workspaceId, type: "quick-note" } };
  }

  private collectionScope(item: KnowledgeCollection): ResourceScope {
    return { resource: { id: item.id, workspaceId: item.workspaceId, type: "knowledge-collection" } };
  }

  private documentScope(item: KnowledgeDocument): ResourceScope {
    return { resource: { id: item.id, workspaceId: item.workspaceId, type: "knowledge-document" },
      parentResource: { id: item.collectionId, workspaceId: item.workspaceId, type: "knowledge-collection" },
      ...(item.sourceNote ? { sourceResource: { id: item.sourceNote.id, workspaceId: item.workspaceId, type: "quick-note" as const } } :
        item.refinerySource ? { sourceResource: { id: item.refinerySource.sourceId, workspaceId: item.workspaceId, type: "knowledge-source" as const } } : {})
    };
  }

  private async documentWriteProof(actor: RequestActor, workspaceId: string, action: Permission, document: KnowledgeDocument) {
    const scope = this.documentScope(document);
    const write = await this.authoriseWrite(actor, workspaceId, action, scope);
    const read = await this.authoriseWrite(actor, workspaceId, "knowledge:read", scope);
    if (!document.refinerySource) return this.combineProofs(write, read);
    const provenance = await this.documentProvenanceValidity(actor, workspaceId, document);
    if (!provenance.accessible) throw new PlatformNotFoundError("Document not found");
    return this.combineProofs(write, read, { ...read, revision: provenance.accessRevision, validUntil: provenance.validUntil });
  }

  private scope(actor: RequestActor, workspaceId: string, action: Permission = "knowledge:read"): Promise<number> {
    return this.deps.authorisation.requireResourceScope({ ...actor, workspaceId, action });
  }

  private authorise(actor: RequestActor, workspaceId: string, action: Permission, scope: ResourceScope): Promise<number> {
    return this.deps.authorisation.require({ ...actor, workspaceId, action, ...scope });
  }

  private authoriseWrite(actor: RequestActor, workspaceId: string, action: Permission, scope: ResourceScope) {
    return this.deps.authorisation.requireForWrite({ ...actor, workspaceId, action, ...scope });
  }

  private combineProofs(...proofs: AuthorisationWriteProof[]): AuthorisationWriteProof {
    const [first, ...rest] = proofs;
    if (!first || rest.some((proof) => proof.revision !== first.revision)) throw new AuthorisationStateChangedError();
    const deadlines = proofs.map((proof) => proof.validUntil).filter((value): value is number => value !== null);
    return { revision: first.revision, evaluatedAt: Math.max(...proofs.map((proof) => proof.evaluatedAt)),
      validUntil: deadlines.length ? Math.min(...deadlines) : null };
  }

  private async filter<T>(actor: RequestActor, workspaceId: string, items: readonly T[], scopes: readonly ResourceScope[]): Promise<readonly T[]> {
    return (await this.filterWithRevision(actor, workspaceId, items, scopes)).items;
  }

  private async filterWithRevision<T>(actor: RequestActor, workspaceId: string, items: readonly T[],
    scopes: readonly ResourceScope[]): Promise<{ items: readonly T[]; revision: number }> {
    const request = { ...actor, workspaceId, action: "knowledge:read" as const };
    const first = await this.deps.authorisation.evaluateResources(request, scopes);
    const second = await this.deps.authorisation.evaluateResources(request, scopes);
    if (first.revision !== second.revision) throw new AuthorisationStateChangedError();
    return {
      items: items.filter((_item, index) => first.decisions[index]?.allowed && second.decisions[index]?.allowed),
      revision: second.revision
    };
  }

  private validateMetadata(name: string, description: string, tags: string[], maxName: number): void {
    if (!name.trim() || name.trim().length > maxName || description.length > 1000 || tags.length > 50 ||
        tags.some((tag) => !tag || tag !== tag.trim() || tag.length > 50)) throw new PlatformInvalidInputError("Invalid metadata");
  }

  private validateReviewInterval(reviewIntervalDays: number | null): void {
    if (reviewIntervalDays !== null && (!Number.isInteger(reviewIntervalDays) ||
        reviewIntervalDays < 1 || reviewIntervalDays > 3650)) {
      throw new PlatformInvalidInputError("Invalid review interval");
    }
  }

  private validateDocument(input: DocumentInput): void {
    this.validateMetadata(input.title, input.description, input.tags, 200);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.slug) || input.slug.length > 200 ||
        input.markdown.length > 500000 || input.changeSummary.length > 1000) throw new PlatformInvalidInputError("Invalid document");
  }

  private validateNote(input: NoteInput): void {
    this.validateMetadata(input.title, "", input.tags, 200);
    if (input.content.length > 500000) throw new PlatformInvalidInputError("Invalid note");
  }

  private check(result: PlatformWriteResult, success: "created" | "updated"): void {
    if (result === success) return;
    if (result === "not_found") throw new PlatformNotFoundError("Resource not found");
    throw new PlatformConflictError(result === "stale_authorisation" ? "Access changed; retry the request" : "Resource changed or is archived");
  }

  private event(actor: RequestActor, workspaceId: string, action: AuditInput["action"],
    resourceType: AuditInput["resourceType"], resourceId: string) {
    return this.deps.audit.createEvent({ organisationId: actor.organisationId, workspaceId, actorId: actor.principalId,
      action, resourceType, resourceId, outcome: "success", requestId: actor.requestId });
  }
}
