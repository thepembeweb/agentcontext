import { expect } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import type { FastifyInstance } from "fastify";
import { login } from "./iam-conformance";
import { journalFixture } from "./live-retrieval-journal";

export function client(app: FastifyInstance,headers: { cookie: string; "x-csrf-token": string }) {
  return async (operation: keyof typeof apiContract,params: Record<string,string> = {},body?: object,status = 200): Promise<unknown> => {
    const route = apiContract[operation], url = route.path.replace(/:(\w+)/gu,(_part,key: string) => encodeURIComponent(params[key]!));
    const response = await app.inject({ method: route.method,url,headers,...(body && { payload: body }) });
    expect(response.statusCode,operation+" "+response.body).toBe(status);
    return response.statusCode === 204 ? undefined : response.json();
  };
}
export async function publishJournal(app: FastifyInstance) {
  const headers = await login(app), call = client(app,headers);
  const workspace = apiContract.createWorkspace.responses[201].parse(await call("createWorkspace",{},
    { name: "Records",description: "",type: "knowledge" },201)).data;
  const p = { id: workspace.id };
  if (workspace.publicationPolicy !== "allow-owner-self-approval") await call("updateWorkspacePublicationPolicy",p,{
    expectedPolicy: workspace.publicationPolicy,policy: "allow-owner-self-approval" });
  const collection = apiContract.createCollection.responses[201].parse(await call("createCollection",p,{
    name: "Operating notes",description: "",tags: [],reviewIntervalDays: 7 },201)).data;
  await call("createCollection",p,{ name: "Operating Notes",description: "",tags: [] },409);
  const note = apiContract.createQuickNote.responses[201].parse(await call("createQuickNote",p,{
    title: "Journal",content: "The journal preserves event order. The rationale for asynchronous delivery is not documented.",tags: ["journal"] },201)).data;
  const doc = apiContract.promoteQuickNote.responses[201].parse(await call("promoteQuickNote",{ ...p,noteId: note.id },{
    collectionId: collection.id,slug: "journal",expectedVersion: note.version },201)).data;
  const document = { ...p,documentId: doc.id };
  const first = doc.currentDraftRevisionId!;
  const body = { expectedRevisionId: first,markdown: journalFixture.markdown,changeSummary: "Clarify",title: "Journal",
    slug: "journal",tags: ["journal"],description: "" };
  const draft = apiContract.saveDocument.responses[200].parse(await call("saveDocument",document,body)).data;
  await call("saveDocument",document,body,409);
  const revisions = apiContract.listDocumentRevisions.responses[200].parse(await call("listDocumentRevisions",document)).data;
  expect(revisions.map(v => v.markdown)).toEqual([note.content,body.markdown]);
  const review = apiContract.submitPublicationReview.responses[201].parse(await call("submitPublicationReview",document,{
    expectedRevisionId: draft.currentDraftRevisionId },201)).data;
  const rp = { ...p,reviewId: review.id };
  const approved = apiContract.approvePublicationReview.responses[200].parse(await call("approvePublicationReview",rp,{ expectedVersion: review.version })).data;
  await call("publishReview",rp,{ expectedVersion: approved.version });
  const search = apiContract.searchKnowledge.responses[200].parse(await call("searchKnowledge",p,{ query: "journal",strategy: "lexical",topK: 2 }));
  expect(search.data.length).toBeGreaterThan(0);
  const citation = search.data[0]!.citation;
  const cp = { ...document,revisionId: citation.revisionId,chunkId: citation.chunkId };
  expect(apiContract.getCitation.responses[200].parse(await call("getCitation",cp)).data).toEqual(citation);
  return { headers,p,document,cp,citation,collectionId: collection.id,noteId: note.id,createdBy: doc.createdBy,
    edit: { ...body,expectedRevisionId: draft.currentDraftRevisionId } };
}

export async function knowledgeConformance(app: FastifyInstance) {
  const { createdBy,...journal } = await publishJournal(app);
  const { headers,p,citation,document,collectionId,noteId } = journal;
  const call = client(app,headers);
  const source = apiContract.createSource.responses[201].parse(await call("createSource",p,{ name: "Journal sources",type: "quick-notes",
    connectorId: null,configuration: { noteIds: [noteId] } },201)).data;
  const sp = { ...p,sourceId: source.id };
  const sync = apiContract.syncSource.responses[200].parse(await call("syncSource",sp,{})).data;
  expect(sync.outcome).toBe("created");
  expect(apiContract.syncSource.responses[200].parse(await call("syncSource",sp,{})).data).toMatchObject({ outcome: "unchanged",job: null });
  const jobId = sync.job!.id;
  await call("runIngestionJob",{ ...p,jobId },{});
  const session = apiContract.createRefinementSession.responses[201].parse(await call("createRefinementSession",p,{
    ingestionJobId: jobId,title: "Journal design",objective: "Record the delivery rationale" },201)).data;
  const sessionParams = { ...p,sessionId: session.session.id };
  const answered = apiContract.answerRefinementQuestion.responses[200].parse(await call("answerRefinementQuestion",sessionParams,{
    expectedVersion: session.version,questionId: session.session.questions[0]!.id,text: "Delivery must preserve the original event order." })).data;
  expect(answered.session.answers).toHaveLength(1);
  const generated = apiContract.generateRefinementDraft.responses[200].parse(await call("generateRefinementDraft",sessionParams,{ expectedVersion: answered.version })).data;
  const reviewed = apiContract.reviewRefinementDraft.responses[200].parse(await call("reviewRefinementDraft",sessionParams,{ expectedVersion: generated.version })).data;
  await call("convertRefinementSession",sessionParams,{ collectionId,title: "Journal evidence",slug: "journal-evidence",
    description: "",tags: [],changeSummary: "Refinery draft",expectedVersion: reviewed.version },201);
  const input = { name: "Journal retrieval",description: "",cases: [{ query: "journal",principalId: createdBy,
    relevanceLabels: [{ documentId: document.documentId,chunkId: citation.chunkId,relevance: 3 }],expectedCitationRevisionIds: [citation.revisionId],expectedEvidenceAvailability: "available" }] };
  const dataset = apiContract.createEvaluationDataset.responses[201].parse(await call("createEvaluationDataset",p,input,201)).data;
  const run = apiContract.runEvaluation.responses[201].parse(await call("runEvaluation",p,{ datasetId: dataset.id,datasetVersion: 1,strategy: "lexical",topK: 2 },201)).data;
  expect(run.results[0]!.metrics.precisionAtK).toBe(0.5);
  const dp = { ...p,datasetId: dataset.id };
  await call("updateEvaluationDataset",dp,{ ...input,description: "Edited",expectedVersion: 1 });
  await call("getKnowledgeFreshness",p);
  return { ...journal,sp,jobId,sessionParams,dp };
}
