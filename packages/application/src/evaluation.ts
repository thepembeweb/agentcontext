import { RetrievalStrategies, type EvaluationCase, type EvaluationDataset, type EvaluationRun,type ProductionTiming, type RetrievalMetrics, type RetrievalResult } from "@agentcontext/domain";
import type {
  AuthorisationService, Clock, EvaluationDirectory, EvaluationTransactions, IdGenerator, WorkspaceDirectory
} from "@agentcontext/ports";
import type { AuditService } from "./audit";
import type { RetrievalService, RetrievalInput, RankedSearch } from "./retrieval";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";

type CaseInput = Omit<EvaluationCase, "id">;
export interface DatasetInput { name: string; description: string; cases: CaseInput[] }
export interface DatasetUpdateInput extends DatasetInput { expectedVersion: number }
export interface RunInput {
  profile?: RetrievalInput["profile"]; rerank?: boolean | undefined;
  datasetId: string; datasetVersion: number; strategy: (typeof RetrievalStrategies)[number]; topK: number;
}

function datasetVersionKey(dataset: Pick<EvaluationDataset, "id" | "version">): string {
  return `${dataset.id}\u0000${dataset.version}`;
}

function combinedTiming(a: ProductionTiming | undefined,b: ProductionTiming | undefined) {
  if (!a || !b) return undefined;
  return { lexicalMs: a.lexicalMs+b.lexicalMs,embeddingMs: a.embeddingMs+b.embeddingMs,vectorMs: a.vectorMs+b.vectorMs,
    fusionMs: a.fusionMs+b.fusionMs,rerankMs: a.rerankMs+b.rerankMs,revalidationMs: a.revalidationMs+b.revalidationMs };
}

function gain(relevance: number, rank: number): number {
  return (2 ** relevance - 1) / Math.log2(rank + 1);
}

function targetKey(label: CaseInput["relevanceLabels"][number]): string {
  return label.chunkId === null ? `document:${label.documentId}` : `chunk:${label.documentId}:${label.chunkId}`;
}

/** Standard fixed-k metrics; a document-level label credits at most one result chunk per document. */
export function caseMetrics(testCase: CaseInput, results: readonly Pick<RetrievalResult, "documentId" | "chunkId">[],
  topK: number): RetrievalMetrics {
  const relevant = testCase.relevanceLabels.filter((label) => label.relevance > 0);
  const topResults = results.slice(0, topK);
  const matches = (label: CaseInput["relevanceLabels"][number], result: Pick<RetrievalResult, "documentId" | "chunkId">) =>
    label.documentId === result.documentId && (label.chunkId === null || label.chunkId === result.chunkId);
  if (relevant.length === 0) {
    return { precisionAtK: null, recallAtK: null, hitRateAtK: null, reciprocalRank: null, ndcgAtK: null };
  }
  const credited = new Set<string>();
  let relevantResultCount = 0;
  let firstRank = 0;
  const dcg = topResults.reduce((total, result, index) => {
    const available = relevant.filter((label) => matches(label, result) && !credited.has(targetKey(label)));
    if (available.length === 0) return total;
    const best = available.reduce((maximum, label) => Math.max(maximum, label.relevance), 0);
    const bestLabel = available.find((label) => label.relevance === best);
    if (!bestLabel) return total;
    credited.add(targetKey(bestLabel));
    relevantResultCount++;
    if (firstRank === 0) firstRank = index + 1;
    return total + gain(best, index + 1);
  }, 0);
  const ideal = relevant.map((label) => label.relevance).sort((left, right) => right - left)
    .slice(0, topK).reduce((total, relevance, index) => total + gain(relevance, index + 1), 0);
  const idcg = ideal;
  const matchedTargets = credited.size;
  return {
    precisionAtK: relevantResultCount / topK,
    recallAtK: matchedTargets / relevant.length,
    hitRateAtK: relevantResultCount > 0 ? 1 : 0,
    reciprocalRank: firstRank > 0 ? 1 / firstRank : 0,
    ndcgAtK: idcg > 0 ? dcg / idcg : null
  };
}

function aggregate(results: readonly { metrics: RetrievalMetrics }[]): RetrievalMetrics | null {
  if (results.length === 0) return null;
  type MetricKey = "precisionAtK" | "recallAtK" | "hitRateAtK" | "reciprocalRank" | "ndcgAtK";
  const average = (key: MetricKey) => {
    const values = results.map((result) => result.metrics[key]).filter((value): value is number => value !== null);
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  };
  return {
    precisionAtK: average("precisionAtK"),
    recallAtK: average("recallAtK"),
    hitRateAtK: average("hitRateAtK"),
    reciprocalRank: average("reciprocalRank"),
    ndcgAtK: average("ndcgAtK")
  };
}

export class EvaluationService {
  constructor(private readonly deps: {
    reader: EvaluationDirectory; transactions: EvaluationTransactions; retrieval: RetrievalService;
    workspaces: WorkspaceDirectory; authorisation: AuthorisationService;
    clock: Clock; ids: IdGenerator; audit: AuditService;
  }) {}

  async listDatasets(actor: RequestActor, workspaceId: string): Promise<readonly EvaluationDataset[]> {
    await this.requireWorkspace(workspaceId);
    await this.deps.authorisation.require({ ...actor, workspaceId, action: "permission:manage" });
    const datasets = await this.deps.reader.listDatasets(workspaceId);
    const accessible = await this.accessibleDatasetVersions(actor, workspaceId, datasets, "historical");
    return datasets.filter((dataset) => accessible.has(datasetVersionKey(dataset)));
  }

  async listDatasetVersions(actor: RequestActor, workspaceId: string, datasetId: string): Promise<readonly EvaluationDataset[]> {
    await this.requireWorkspace(workspaceId);
    await this.deps.authorisation.require({ ...actor, workspaceId, action: "permission:manage" });
    const versions = await this.deps.reader.listDatasetVersions(workspaceId, datasetId);
    if (versions.length === 0) throw new PlatformNotFoundError("Evaluation dataset not found");
    const accessible = await this.accessibleDatasetVersions(actor, workspaceId, versions, "historical");
    if (accessible.size !== versions.length) throw new PlatformNotFoundError("Evaluation dataset not found");
    return versions;
  }

  async listRuns(actor: RequestActor, workspaceId: string): Promise<readonly EvaluationRun[]> {
    await this.requireWorkspace(workspaceId);
    await this.deps.authorisation.require({ ...actor, workspaceId, action: "permission:manage" });
    const runs = await this.deps.reader.listRuns(workspaceId);
    const datasetsByRun = await Promise.all(runs.map((run) =>
      this.deps.reader.findDataset(workspaceId, run.datasetId, run.datasetVersion)));
    const datasets = [...new Map(datasetsByRun.filter((dataset): dataset is EvaluationDataset => dataset !== null)
      .map((dataset) => [datasetVersionKey(dataset), dataset])).values()];
    const accessible = await this.accessibleDatasetVersions(actor, workspaceId,
      datasets.filter((dataset): dataset is EvaluationDataset => dataset !== null), "historical");
    const refs = runs.some(run => run.retrievalConfiguration.corpus) ? await this.deps.retrieval.historicalReferenceIds(actor,workspaceId) : null;
    return runs.filter(run => accessible.has(datasetVersionKey({ id: run.datasetId, version: run.datasetVersion })) &&
      (!run.retrievalConfiguration.corpus || run.retrievalConfiguration.corpus.every(c => refs?.documentIds.has(c.documentId) && refs.revisionIds.has(c.revisionId))));
  }

  async createDataset(actor: RequestActor, workspaceId: string, input: DatasetInput): Promise<EvaluationDataset> {
    await this.requireWorkspace(workspaceId);
    const proof = await this.deps.authorisation.requireForWrite({ ...actor, workspaceId, action: "permission:manage" });
    this.validateDatasetInput(actor, input);
    if (!await this.casesAreAccessible(actor, workspaceId, input.cases)) {
      throw new PlatformInvalidInputError("Invalid evaluation dataset");
    }
    const dataset: EvaluationDataset = {
      id: this.deps.ids.next("evaluation-dataset"), workspaceId, name: input.name.trim(), description: input.description, version: 1,
      cases: input.cases.map((item) => ({ ...item, id: this.deps.ids.next("evaluation-case"),
        relevanceLabels: item.relevanceLabels.map((label) => ({ ...label })),
        expectedCitationRevisionIds: [...item.expectedCitationRevisionIds] })),
      createdBy: actor.principalId, createdAt: this.deps.clock.now().toISOString()
    };
    const audit = this.deps.audit.createEvent({
      organisationId: actor.organisationId, workspaceId, actorId: actor.principalId, action: "evaluation:dataset:create",
      resourceType: "evaluation-dataset", resourceId: dataset.id, outcome: "success", requestId: actor.requestId
    });
    const result = await this.deps.transactions.createEvaluationDataset(dataset, audit, proof, this.deps.clock);
    if (result === "not_found") throw new PlatformNotFoundError("Workspace not found");
    if (result !== "created") throw new PlatformConflictError("Dataset name is taken or workspace state changed");
    return dataset;
  }

  async updateDataset(actor: RequestActor, workspaceId: string, datasetId: string,
    input: DatasetUpdateInput): Promise<EvaluationDataset> {
    await this.requireWorkspace(workspaceId);
    const proof = await this.deps.authorisation.requireForWrite({ ...actor, workspaceId, action: "permission:manage" });
    this.validateDatasetInput(actor, input);
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
      throw new PlatformInvalidInputError("Invalid expected dataset version");
    }
    const previous = await this.deps.reader.findDataset(workspaceId, datasetId);
    if (!previous) throw new PlatformNotFoundError("Evaluation dataset not found");
    if (previous.version !== input.expectedVersion) throw new PlatformConflictError("Dataset changed; reload before editing");
    if (!await this.casesAreAccessible(actor, workspaceId, input.cases)) {
      throw new PlatformInvalidInputError("Invalid evaluation dataset");
    }
    const updated: EvaluationDataset = {
      id: previous.id, workspaceId, name: input.name.trim(), description: input.description, version: previous.version + 1,
      cases: input.cases.map((item) => ({ ...item, id: this.deps.ids.next("evaluation-case"),
        relevanceLabels: item.relevanceLabels.map((label) => ({ ...label })),
        expectedCitationRevisionIds: [...item.expectedCitationRevisionIds] })),
      createdBy: actor.principalId, createdAt: this.deps.clock.now().toISOString()
    };
    const audit = this.deps.audit.createEvent({
      organisationId: actor.organisationId, workspaceId, actorId: actor.principalId,
      action: "evaluation:dataset:update", resourceType: "evaluation-dataset", resourceId: datasetId,
      outcome: "success", requestId: actor.requestId, metadata: { datasetId, datasetVersion: updated.version }
    });
    const result = await this.deps.transactions.updateEvaluationDataset(previous, updated, audit, proof, this.deps.clock);
    if (result === "not_found") throw new PlatformNotFoundError("Workspace not found");
    if (result !== "updated") throw new PlatformConflictError("Dataset or access changed while creating a new version");
    return updated;
  }

  async run(actor: RequestActor, workspaceId: string, input: RunInput): Promise<EvaluationRun> {
    actor = { ...actor }; input = { ...input };
    await this.requireWorkspace(workspaceId);
    const proof = await this.deps.authorisation.requireForWrite({ ...actor, workspaceId, action: "permission:manage" });
    if (!RetrievalStrategies.some((strategy) => strategy === input.strategy) ||
        !Number.isInteger(input.datasetVersion) || input.datasetVersion < 1 ||
        !Number.isInteger(input.topK) || input.topK < 1 || input.topK > 100) {
      throw new PlatformInvalidInputError("Invalid evaluation run configuration");
    }
    const dataset = await this.deps.reader.findDataset(workspaceId, input.datasetId, input.datasetVersion);
    if (!dataset) throw new PlatformNotFoundError("Evaluation dataset not found");
    // Running executes retrieval against the current corpus; dataset access uses historical
    // authorised references so superseded label targets are not treated as revoked.
    if (!(await this.accessibleDatasetVersions(actor, workspaceId, [dataset], "historical")).has(datasetVersionKey(dataset))) {
      throw new PlatformNotFoundError("Evaluation dataset not found");
    }
    const createdAt = this.deps.clock.now().toISOString();
    const results: EvaluationRun["results"] = [];
    let production: RankedSearch["production"], corpus: RankedSearch["corpus"];
    for (const testCase of dataset.cases) {
      const ranked = await this.deps.retrieval.previewRanked(actor, workspaceId,
        { query: testCase.query, strategy: input.strategy, topK: input.topK,profile: input.profile,rerank: input.rerank });
      const retrieved = ranked.results;
      if (ranked.production) {
        const stats = ranked.production;
        if (production && (production.corpusDigest !== stats.corpusDigest || production.profile !== stats.profile))
          throw new PlatformConflictError("Evaluation corpus changed");
        corpus = ranked.corpus;
        production = production ? { ...stats,timing: combinedTiming(production.timing,stats.timing),reranker: production.reranker ?? stats.reranker,requests: production.requests+stats.requests,elapsedMs: production.elapsedMs+stats.elapsedMs,
          reservedMicroUsd: production.reservedMicroUsd+stats.reservedMicroUsd,estimatedMicroUsd: production.estimatedMicroUsd === null ||
            stats.estimatedMicroUsd === null ? null : production.estimatedMicroUsd+stats.estimatedMicroUsd } : stats;
      }
      const failureCategory = testCase.expectedEvidenceAvailability === "available" && retrieved.length === 0
        ? "missing-evidence"
        : testCase.expectedEvidenceAvailability === "unavailable" && retrieved.length > 0
          ? "unexpected-evidence"
          : retrieved.length > 0 && testCase.expectedCitationRevisionIds.length > 0 &&
              !retrieved.some((result) => testCase.expectedCitationRevisionIds.includes(result.revisionId))
            ? "unexpected-revision"
            : null;
      results.push({ caseId: testCase.id,metrics: caseMetrics(testCase,retrieved,input.topK),failureCategory,
        ...(ranked.production && { production: ranked.production,retrieved: retrieved.map(({ documentId,revisionId,chunkId,rank }) => ({ documentId,revisionId,chunkId,rank })) }) });
    }
    const run: EvaluationRun = {
      id: this.deps.ids.next("evaluation-run"), workspaceId, datasetId: dataset.id, datasetVersion: dataset.version,
      retrievalConfiguration: { strategy: input.strategy, topK: input.topK,...(production && { production,corpus }) }, status: "completed",
      results, aggregateMetrics: aggregate(results), createdAt, completedAt: this.deps.clock.now().toISOString()
    };
    const audit = this.deps.audit.createEvent({
      organisationId: actor.organisationId, workspaceId, actorId: actor.principalId, action: "evaluation:run",
      resourceType: "evaluation-run", resourceId: run.id, outcome: "success", requestId: actor.requestId,
      metadata: { datasetId: dataset.id, datasetVersion: dataset.version }
    });
    const result = await this.deps.transactions.recordEvaluationRun(run, dataset, audit, proof, this.deps.clock);
    if (result === "not_found") throw new PlatformNotFoundError("Workspace not found");
    if (result !== "created") throw new PlatformConflictError("Dataset or access changed during the evaluation run");
    return run;
  }

  private async requireWorkspace(workspaceId: string): Promise<void> {
    if (!await this.deps.workspaces.findById(workspaceId)) throw new PlatformNotFoundError("Workspace not found");
  }

  private validateDatasetInput(actor: RequestActor, input: DatasetInput): void {
    const name = input.name.trim();
    if (!name || name.length > 200 || input.description.length > 1000 ||
        input.cases.length === 0 || input.cases.length > 100) {
      throw new PlatformInvalidInputError("Invalid evaluation dataset");
    }
    for (const item of input.cases) {
      const pairs = item.relevanceLabels.map((label) => `${label.documentId}\u0000${label.chunkId ?? ""}`);
      if (!item.query.trim() || item.query.length > 10000 || item.relevanceLabels.length > 100 ||
          new Set(pairs).size !== pairs.length ||
          item.relevanceLabels.some((label) => !label.documentId || !Number.isInteger(label.relevance) ||
            label.relevance < 0 || label.relevance > 3) ||
          item.expectedCitationRevisionIds.length > 100 ||
          new Set(item.expectedCitationRevisionIds).size !== item.expectedCitationRevisionIds.length ||
          item.expectedCitationRevisionIds.some((id) => !id || id.length > 128) ||
          !["available", "unavailable"].includes(item.expectedEvidenceAvailability)) {
        throw new PlatformInvalidInputError("Invalid evaluation case");
      }
      if (item.principalId !== actor.principalId) throw new PlatformInvalidInputError("Invalid evaluation case");
    }
  }

  private async accessibleDatasetVersions(actor: RequestActor, workspaceId: string,
    datasets: readonly EvaluationDataset[], mode: "active" | "historical"): Promise<ReadonlySet<string>> {
    const references = mode === "historical"
      ? await this.deps.retrieval.historicalReferenceIds(actor, workspaceId)
      : await this.deps.retrieval.accessibleReferenceIds(actor, workspaceId);
    return new Set(datasets.filter((dataset) => dataset.workspaceId === workspaceId &&
      dataset.cases.every((testCase) => this.caseIsAccessible(actor, testCase, references))
    ).map(datasetVersionKey));
  }

  private async casesAreAccessible(actor: RequestActor, workspaceId: string, cases: readonly CaseInput[]): Promise<boolean> {
    // Authoring validates against the active searchable corpus, unlike historical inspection.
    const references = await this.deps.retrieval.accessibleReferenceIds(actor, workspaceId);
    return cases.every((testCase) => this.caseIsAccessible(actor, testCase, references));
  }

  private caseIsAccessible(actor: RequestActor, testCase: CaseInput,
    references: Awaited<ReturnType<RetrievalService["accessibleReferenceIds"]>>): boolean {
    return testCase.principalId === actor.principalId &&
      testCase.relevanceLabels.every((label) => references.documentIds.has(label.documentId) &&
        (label.chunkId === null || references.chunkIds.has(label.chunkId))) &&
      testCase.expectedCitationRevisionIds.every((revisionId) => references.revisionIds.has(revisionId));
  }
}
