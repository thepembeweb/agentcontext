import type { AuditEvent, EvaluationDataset, EvaluationRun } from "@agentcontext/domain";
import type { AuthorisationWriteProof as Proof, EvaluationDirectory, EvaluationTransactions } from "@agentcontext/ports";
import { KnowledgeRequest, KnowledgeRows, requireState, same } from "./knowledge-state";
import { fingerprint } from "./schema";

async function dataset(r: KnowledgeRows,id: string,version?: number): Promise<EvaluationDataset | null> {
  const revision = version ?? (await r.one("knowledge_datasets",{ id }))?.revision;
  if (!revision) return null;
  const row = await r.one("knowledge_dataset_versions",{ id,revision });
  if (!row) return null;
  const cases = (await r.list("knowledge_cases",{ datasetId: id,version: revision })).sort((a,b) => a.ordinal-b.ordinal).map(c => c.value);
  return { ...row.value,cases };
}
export class MongoKnowledgeEvaluation implements EvaluationDirectory, EvaluationTransactions {
  constructor(private readonly request: KnowledgeRequest) {}
  findDataset(ws: string,id: string,version?: number) { return this.request.read(ws,r => dataset(r,id,version)); }
  listDatasets(ws: string) { return this.request.read(ws,async r => {
    const datasets: EvaluationDataset[] = [];
    for (const row of await r.list("knowledge_datasets",{})) { const d = await dataset(r,row.id,row.revision); requireState(d); datasets.push(d); }
    return datasets;
  }); }
  listDatasetVersions(ws: string,id: string) { return this.request.read(ws,async r => {
    const versions: EvaluationDataset[] = [];
    for (const row of (await r.list("knowledge_dataset_versions",{ id })).sort((a,b) => a.revision-b.revision)) {
      const d = await dataset(r,id,row.revision); requireState(d); versions.push(d);
    }
    return versions;
  }); }
  listRuns(ws: string) { return this.request.read(ws,async r => {
    const runs: EvaluationRun[] = [];
    for (const row of await r.list("knowledge_runs",{})) {
      const results = (await r.list("knowledge_results",{ runId: row.id })).sort((a,b) => a.ordinal-b.ordinal).map(c => c.value);
      runs.push({ ...row.value,results });
    }
    return runs;
  }); }
  createEvaluationDataset(value: EvaluationDataset,audit: AuditEvent,proof: Proof) { return this.save(null,value,audit,proof); }
  updateEvaluationDataset(previous: EvaluationDataset,value: EvaluationDataset,audit: AuditEvent,proof: Proof) { return this.save(previous,value,audit,proof); }
  private save(previous: EvaluationDataset | null,value: EvaluationDataset,audit: AuditEvent,proof: Proof) {
    return this.request.commit("dataset-version",{ previous,value },[audit],proof,previous ? "updated" : "created",async (r,c) => {
      const { cases,...metadata } = c.value, { id,version } = metadata;
      requireState(version === (c.previous?.version ?? 0)+1 && same(await dataset(r,id),c.previous) &&
        cases.length && new Set(cases.map(item => item.id)).size === cases.length);
      const nameKey = metadata.name.toLowerCase();
      if (c.previous) await r.replace("knowledge_datasets",id,c.previous.version,{ nameKey });
      else await r.insert("knowledge_datasets",{ id,nameKey });
      await r.insert("knowledge_dataset_versions",{ id,revision: version,value: metadata });
      for (const [ordinal,item] of cases.entries()) await r.insert("knowledge_cases",{ id: fingerprint([id,version,item.id]),
        datasetId: id,version,ordinal,value: item });
    },{ id: value.id,value });
  }
  recordEvaluationRun(run: EvaluationRun,expected: EvaluationDataset,audit: AuditEvent,proof: Proof) {
    return this.request.commit("evaluation-run",{ run,expected },[audit],proof,"created",async (r,c) => {
      const { results,...metadata } = c.run;
      requireState(same(await dataset(r,metadata.datasetId,metadata.datasetVersion),c.expected) && metadata.status === "completed" &&
        metadata.completedAt && same(results.map(result => result.caseId),c.expected.cases.map(item => item.id)) &&
        c.expected.cases.every(item => item.principalId === this.request.actor.principalId));
      await r.insert("knowledge_runs",{ id: metadata.id,value: metadata,principalId: this.request.actor.principalId });
      for (const [ordinal,result] of results.entries()) await r.insert("knowledge_results",{ id: fingerprint([metadata.id,result.caseId]),
        runId: metadata.id,ordinal,value: result });
    },{ id: run.id,value: run });
  }
}
