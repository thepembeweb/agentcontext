import { RetrievalStrategies, type EvaluationCase, type EvaluationDataset, type EvaluationRun, type RetrievalMetrics, type RetrievalResult } from "@agentcontext/domain";
import type {
  AccountRepository, AuthorisationService, Clock, EvaluationDirectory, EvaluationTransactions, IdGenerator, WorkspaceDirectory
} from "@agentcontext/ports";
import type { AuditService } from "./audit";
import type { RetrievalService } from "./retrieval";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";

type CaseInput = Omit<EvaluationCase, "id">;
export interface DatasetInput { name: string; description: string; cases: CaseInput[] }
export interface RunInput { datasetId: string; strategy: (typeof RetrievalStrategies)[number]; topK: number }

function clamp(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function gain(relevance: number, rank: number): number {
  return (2 ** relevance - 1) / Math.log2(rank + 1);
}

/** Deterministic retrieval metrics for one case; metrics are null when no relevant labels define them. */
export function caseMetrics(testCase: CaseInput, results: readonly Pick<RetrievalResult, "documentId" | "chunkId">[],
  topK: number): RetrievalMetrics {
  const relevant = testCase.relevanceLabels.filter((label) => label.relevance > 0);
  const matches = (label: CaseInput["relevanceLabels"][number], result: Pick<RetrievalResult, "documentId" | "chunkId">) =>
    label.documentId === result.documentId && (label.chunkId === null || label.chunkId === result.chunkId);
  if (relevant.length === 0) {
    return { precisionAtK: null, recallAtK: null, hitRateAtK: null, reciprocalRank: null, ndcgAtK: null };
  }
  const relevantResults = results.filter((result) => relevant.some((label) => matches(label, result)));
  const matchedLabels = relevant.filter((label) => results.some((result) => matches(label, result)));
  const firstRank = results.findIndex((result) => relevant.some((label) => matches(label, result))) + 1;
  const dcg = results.reduce((total, result, index) => {
    const best = Math.max(0, ...testCase.relevanceLabels.filter((label) => matches(label, result)).map((label) => label.relevance));
    return total + gain(best, index + 1);
  }, 0);
  const ideal = [...testCase.relevanceLabels.map((label) => label.relevance)].sort((left, right) => right - left)
    .slice(0, topK).reduce((total, relevance, index) => total + gain(relevance, index + 1), 0);
  return {
    precisionAtK: clamp(relevantResults.length / Math.max(results.length, 1)),
    recallAtK: clamp(matchedLabels.length / relevant.length),
    hitRateAtK: relevantResults.length > 0 ? 1 : 0,
    reciprocalRank: firstRank > 0 ? clamp(1 / firstRank) : 0,
    ndcgAtK: ideal > 0 ? clamp(dcg / ideal) : null
  };
}

function aggregate(results: readonly { metrics: RetrievalMetrics }[]): RetrievalMetrics | null {
  if (results.length === 0) return null;
  const keys = ["precisionAtK", "recallAtK", "hitRateAtK", "reciprocalRank", "ndcgAtK"] as const;
  const totals = Object.fromEntries(keys.map((key) => {
    const values = results.map((result) => result.metrics[key]).filter((value): value is number => value !== null);
    return [key, values.length ? clamp(values.reduce((sum, value) => sum + value, 0) / values.length) : null];
  }));
  return totals as unknown as RetrievalMetrics;
}

export class EvaluationService {
  constructor(private readonly deps: {
    reader: EvaluationDirectory; transactions: EvaluationTransactions; retrieval: RetrievalService;
    accounts: AccountRepository; workspaces: WorkspaceDirectory; authorisation: AuthorisationService;
    clock: Clock; ids: IdGenerator; audit: AuditService;
  }) {}

  async listDatasets(actor: RequestActor, workspaceId: string): Promise<readonly EvaluationDataset[]> {
    await this.requireWorkspace(workspaceId);
    await this.deps.authorisation.require({ ...actor, workspaceId, action: "permission:manage" });
    return this.deps.reader.listDatasets(workspaceId);
  }

  async listRuns(actor: RequestActor, workspaceId: string): Promise<readonly EvaluationRun[]> {
    await this.requireWorkspace(workspaceId);
    await this.deps.authorisation.require({ ...actor, workspaceId, action: "permission:manage" });
    return this.deps.reader.listRuns(workspaceId);
  }

  async createDataset(actor: RequestActor, workspaceId: string, input: DatasetInput): Promise<EvaluationDataset> {
    await this.requireWorkspace(workspaceId);
    const proof = await this.deps.authorisation.requireForWrite({ ...actor, workspaceId, action: "permission:manage" });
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
          !["sufficient", "insufficient"].includes(item.expectedEvidenceAvailability)) {
        throw new PlatformInvalidInputError("Invalid evaluation case");
      }
      const principal = await this.deps.accounts.findById(item.principalId);
      if (!principal || principal.user.organisationId !== actor.organisationId) {
        throw new PlatformInvalidInputError("Evaluation case principal is not in this organisation");
      }
    }
    const dataset: EvaluationDataset = {
      id: this.deps.ids.next("evaluation-dataset"), workspaceId, name, description: input.description, version: 1,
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

  async run(actor: RequestActor, workspaceId: string, input: RunInput): Promise<EvaluationRun> {
    await this.requireWorkspace(workspaceId);
    const proof = await this.deps.authorisation.requireForWrite({ ...actor, workspaceId, action: "permission:manage" });
    if (!RetrievalStrategies.some((strategy) => strategy === input.strategy) ||
        !Number.isInteger(input.topK) || input.topK < 1 || input.topK > 100) {
      throw new PlatformInvalidInputError("Invalid evaluation run configuration");
    }
    const dataset = await this.deps.reader.findDataset(workspaceId, input.datasetId);
    if (!dataset) throw new PlatformNotFoundError("Evaluation dataset not found");
    const createdAt = this.deps.clock.now().toISOString();
    const results: EvaluationRun["results"] = [];
    for (const testCase of dataset.cases) {
      const retrieved = await this.deps.retrieval.preview({ ...actor, principalId: testCase.principalId }, workspaceId,
        { query: testCase.query, strategy: input.strategy, topK: input.topK });
      const failureCategory = testCase.expectedEvidenceAvailability === "sufficient" && retrieved.length === 0
        ? "missing-evidence"
        : testCase.expectedEvidenceAvailability === "insufficient" && retrieved.length > 0
          ? "unexpected-evidence"
          : retrieved.length > 0 && testCase.expectedCitationRevisionIds.length > 0 &&
              !retrieved.some((result) => testCase.expectedCitationRevisionIds.includes(result.revisionId))
            ? "unexpected-revision"
            : null;
      results.push({ caseId: testCase.id, metrics: caseMetrics(testCase, retrieved, input.topK), failureCategory });
    }
    const run: EvaluationRun = {
      id: this.deps.ids.next("evaluation-run"), workspaceId, datasetId: dataset.id, datasetVersion: dataset.version,
      retrievalConfiguration: { strategy: input.strategy, topK: input.topK }, status: "completed",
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
}
