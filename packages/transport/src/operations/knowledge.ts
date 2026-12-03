import { apiContract } from "@agentcontext/contracts";
import type { KnowledgeService } from "@agentcontext/application";
import type { Handler } from "../index";
import { type ActorAuthentication, actor, invalid, parseBody } from "../validation";

export function knowledgeOperations(service: () => Promise<KnowledgeService>, authentication: () => Promise<ActorAuthentication>) {
  return {
    listQuickNotes: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.listQuickNotes.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).listQuickNotes(user, params.data.id) } };
    },
    getQuickNote: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.getQuickNote.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).getQuickNote(user, params.data.id, params.data.noteId) } };
    },
    createQuickNote: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.createQuickNote.pathParams.safeParse(request.params);
      const body = apiContract.createQuickNote.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 201, body: { data: await (await service()).createQuickNote(user, params.data.id, body.data) } };
    },
    updateQuickNote: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.updateQuickNote.pathParams.safeParse(request.params);
      const body = apiContract.updateQuickNote.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).updateQuickNote(user, params.data.id, params.data.noteId, body.data) } };
    },
    archiveQuickNote: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.archiveQuickNote.pathParams.safeParse(request.params);
      const body = apiContract.archiveQuickNote.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).archiveQuickNote(user, params.data.id, params.data.noteId, body.data.expectedVersion) } };
    },
    promoteQuickNote: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.promoteQuickNote.pathParams.safeParse(request.params);
      const body = apiContract.promoteQuickNote.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 201, body: { data: await (await service()).promoteQuickNote(user, params.data.id, params.data.noteId, body.data) } };
    },
    listCollections: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.listCollections.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).listCollections(user, params.data.id) } };
    },
    createCollection: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.createCollection.pathParams.safeParse(request.params);
      const body = apiContract.createCollection.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 201, body: { data: await (await service()).createCollection(user, params.data.id, body.data) } };
    },
    getCollection: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.getCollection.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).getCollection(user, params.data.id, params.data.collectionId) } };
    },
    updateCollection: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.updateCollection.pathParams.safeParse(request.params);
      const body = apiContract.updateCollection.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).updateCollection(user, params.data.id, params.data.collectionId, body.data) } };
    },
    archiveCollection: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.archiveCollection.pathParams.safeParse(request.params);
      if (!params.success || !apiContract.archiveCollection.body.safeParse(parseBody(request.body)).success) return invalid();
      return { status: 200, body: { data: await (await service()).archiveCollection(user, params.data.id, params.data.collectionId) } };
    },
    listDocuments: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.listDocuments.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).listDocuments(user, params.data.id) } };
    },
    createDocument: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.createDocument.pathParams.safeParse(request.params);
      const body = apiContract.createDocument.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 201, body: { data: await (await service()).createDocument(user, params.data.id, body.data) } };
    },
    getDocument: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.getDocument.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).getDocument(user, params.data.id, params.data.documentId) } };
    },
    saveDocument: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.saveDocument.pathParams.safeParse(request.params);
      const body = apiContract.saveDocument.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).saveDocument(user, params.data.id, params.data.documentId, body.data) } };
    },
    listDocumentRevisions: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.listDocumentRevisions.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).revisions(user, params.data.id, params.data.documentId) } };
    },
    restoreDocument: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.restoreDocument.pathParams.safeParse(request.params);
      const body = apiContract.restoreDocument.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).restoreDocument(user, params.data.id, params.data.documentId, body.data) } };
    },
    archiveDocument: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.archiveDocument.pathParams.safeParse(request.params);
      const body = apiContract.archiveDocument.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).archiveDocument(user, params.data.id, params.data.documentId, body.data.expectedRevisionId) } };
    }
  } satisfies Record<"listQuickNotes" | "getQuickNote" | "createQuickNote" | "updateQuickNote" | "archiveQuickNote" | "promoteQuickNote" |
    "listCollections" | "createCollection" | "getCollection" | "updateCollection" | "archiveCollection" |
    "listDocuments" | "createDocument" | "getDocument" | "saveDocument" | "listDocumentRevisions" | "restoreDocument" | "archiveDocument", Handler>;
}
