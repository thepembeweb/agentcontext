import { RefineryRecordDto } from "@agentcontext/contracts";
import type { AuditEvent, DocumentRevision, IngestionJob, KnowledgeDocument, KnowledgeSource, RefineryRecord, SourceSnapshot } from "@agentcontext/domain";
import type { AuthorisationWriteProof as Proof, RefineryDirectory, RefineryTransactions } from "@agentcontext/ports";
import { installDraft } from "./knowledge-documents";
import { ingestionOutput } from "./knowledge-sources";
import { KnowledgeRequest, KnowledgeRows, requireState, same } from "./knowledge-state";
import { fingerprint } from "./schema";

const parts = { questions: "knowledge_questions",answers: "knowledge_answers",claims: "knowledge_claims",
  evidence: "knowledge_evidence",assessments: "knowledge_assessments",questionEvidence: "knowledge_evidence_links" } as const;
function split(record: RefineryRecord) {
  const { session,claims,evidence,assessments,questionEvidence,source: _source,...rest } = record;
  const { questions,answers,...metadata } = session;
  return { metadata: { ...rest,session: metadata },children: { questions,answers,claims,evidence,assessments,questionEvidence } };
}
async function load(r: KnowledgeRows,id: string) {
  const row = await r.one("knowledge_refineries",{ id });
  if (!row) return null;
  const children: Record<string,unknown[]> = {};
  for (const [key,table] of Object.entries(parts))
    children[key] = (await r.list(table,{ sessionId: id },key === "assessments" ? 10000 : 1000)).sort((a,b) => a.ordinal-b.ordinal).map(p => p.value);
  const { questions,answers,...other } = children;
  return RefineryRecordDto.parse({ ...row.value,...other,session: { ...row.value.session,questions,answers },
    source: await ingestionOutput(r,row.value.ingestionJobId) });
}
async function save(r: KnowledgeRows,previous: RefineryRecord | null,updated: RefineryRecord) {
  const id = updated.session.id, data = split(updated), before = previous && split(previous);
  requireState(updated.version === (previous?.version ?? 0)+1 && (!previous || previous.session.id === id) &&
    same(await load(r,id),previous));
  if (previous) await r.replace("knowledge_refineries",id,previous.version,{ value: data.metadata });
  else await r.insert("knowledge_refineries",{ id,value: data.metadata });
  for (const key of Object.keys(parts) as (keyof typeof parts)[]) {
    const prior = before?.children[key] ?? [], next = data.children[key], table = parts[key];
    requireState(next.length >= prior.length);
    for (const [ordinal,value] of next.entries()) {
      const childId = "id" in value ? value.id : fingerprint([id,key,ordinal]);
      if (ordinal >= prior.length) await r.insert(table,{ id: childId,sessionId: id,ordinal,value });
      else if (!same(prior[ordinal],value)) {
        const original = previous?.claims[ordinal];
        requireState(key === "claims" && original && "statement" in value &&
          same(original,{ ...value,verificationStatus: original.verificationStatus,evidenceIds: original.evidenceIds }) &&
          original.evidenceIds.every(evidenceId => value.evidenceIds.includes(evidenceId)));
        const row = await r.one(table,{ id: childId,sessionId: id,ordinal });
        requireState(row && same(row.value,prior[ordinal]));
        await r.replace(table,childId,row.revision,{ sessionId: id,ordinal,value });
      }
    }
  }
}
export class MongoRefinery implements RefineryDirectory, RefineryTransactions {
  constructor(private readonly request: KnowledgeRequest) {}
  find(ws: string,id: string) { return this.request.read(ws,r => load(r,id)); }
  list(ws: string) { return this.request.read(ws,async r => {
    const records: RefineryRecord[] = [];
    for (const row of await r.list("knowledge_refineries",{})) {
      const value = await load(r,row.id);
      if (value) records.push(value);
    }
    return records;
  }); }
  saveRefinery(previous: RefineryRecord | null,updated: RefineryRecord,job: IngestionJob,source: KnowledgeSource,
    snapshots: readonly SourceSnapshot[],audit: AuditEvent,proof: Proof) {
    return this.request.commit("refinery-save",{ previous,updated,job,source,snapshots },[audit],proof,previous ? "updated" : "created",async (r,c) => {
      requireState(c.updated.session.workspaceId === r.scope.workspaceId && c.job.status === "completed" && c.job.id === c.updated.ingestionJobId &&
        same((await r.one("knowledge_jobs",{ id: c.job.id }))?.value ?? null,c.job) && c.job.sourceId === c.source.id &&
        same((await r.one("source_bindings",{ id: c.source.id }))?.value ?? null,c.source) &&
        same(c.updated.session.sourceSnapshotIds,c.job.snapshotIds) && same(c.snapshots.map(s => s.id),c.job.snapshotIds) &&
        same(await ingestionOutput(r,c.job.id),c.updated.source));
      const ids = new Set(c.updated.evidence.map(e => e.id));
      requireState(c.updated.assessments.every(a => a.evidenceIds.every(id => ids.has(id)) &&
        (a.target === "claim" ? c.updated.claims.some(claim => claim.id === a.targetId) :
          (a.target === "gap" ? c.updated.gapIds : c.updated.contradictionIds).includes(a.targetId))) &&
        c.updated.questionEvidence.every(link => ids.has(link.evidenceId)));
      requireState(c.updated.claims.every(claim => claim.workspaceId === r.scope.workspaceId && claim.refinementSessionId === c.updated.session.id &&
        claim.evidenceIds.every(id => ids.has(id))) && c.updated.evidence.every(e => e.workspaceId === r.scope.workspaceId &&
          (e.type !== "source" || c.job.snapshotIds.includes(e.sourceSnapshotId)) &&
          (e.type !== "interview" || c.updated.session.answers.some(a => a.id === e.interviewAnswerId))));
      await save(r,c.previous,c.updated);
    });
  }
  convertRefinery(previous: RefineryRecord,updated: RefineryRecord,document: KnowledgeDocument,revision: DocumentRevision,audit: readonly AuditEvent[],proof: Proof) {
    return this.request.commit("refinery-convert",{ previous,updated,document,revision },audit,proof,"created",async (r,c) => {
      const job = await r.one("knowledge_jobs",{ id: c.previous.ingestionJobId,"value.status": "completed" });
      requireState(job && c.document.refinerySource?.sourceId === job.value.sourceId && c.document.refinerySource.sessionId === c.previous.session.id &&
        c.previous.session.status === "in-review" && c.previous.draftMarkdown === c.revision.markdown &&
        c.updated.session.status === "completed" && c.updated.session.draftRevisionId === c.revision.id &&
        c.revision.provenance.every(e => c.previous.evidence.some(original => original.type === e.type &&
          (original.type === "source" ? original.sourceSnapshotId === e.referenceId && job.value.snapshotIds.includes(e.referenceId) :
            original.type === "interview" && original.interviewAnswerId === e.referenceId))));
      await installDraft(r,c.document,c.revision,this.request.actor.principalId);
      await save(r,c.previous,c.updated);
    });
  }
}
