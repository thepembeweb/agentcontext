import { interruptedIngestionError,type IngestionJob,type IngestionOutput,type SourceSnapshot } from "@agentcontext/domain";
import type { Clock, IngestionDirectory, IngestionTransactions } from "@agentcontext/ports";
import type { AuditService } from "./audit";
import type { SourceService } from "./sources";
import { PlatformConflictError, PlatformNotFoundError, type RequestActor } from "./workspaces";

type RunningStage = "normalising" | "extracting" | "analysing" | "ready-for-refinement";

export class IngestionService {
  constructor(private readonly deps: {
    reader: IngestionDirectory; transactions: IngestionTransactions; sources: SourceService; clock: Clock; audit: AuditService;
  }) {}

  async list(actor: RequestActor, workspaceId: string): Promise<readonly IngestionJob[]> {
    return this.filterJobs(actor, workspaceId, await this.deps.reader.listJobs(workspaceId));
  }

  async filterVisibleJobs(actor: RequestActor, workspaceId: string, jobIds: readonly string[]): Promise<readonly IngestionJob[]> {
    return (await this.filterVisibleJobsWithValidity(actor, workspaceId, jobIds)).map((entry) => entry.job);
  }

  /** Visible jobs with the earliest originating grant deadline backing each job's provenance chain. */
  async filterVisibleJobsWithValidity(actor: RequestActor, workspaceId: string, jobIds: readonly string[]): Promise<readonly {
    job: IngestionJob; validUntil: number | null;
  }[]> {
    const found = await Promise.all([...new Set(jobIds)].map(id => this.deps.reader.findJob(workspaceId,id)));
    const jobs = found.filter(job => job !== null);
    const results = await this.evaluateJobs(actor, workspaceId, jobs);
    return jobs.flatMap((job, index) => {
      const result = results[index];
      return result?.visible ? [{ job, validUntil: result.validUntil }] : [];
    });
  }

  private async filterJobs(actor: RequestActor, workspaceId: string, jobs: readonly IngestionJob[]): Promise<readonly IngestionJob[]> {
    const results = await this.evaluateJobs(actor, workspaceId, jobs);
    return jobs.filter((_job, index) => results[index]?.visible);
  }

  private async evaluateJobs(actor: RequestActor, workspaceId: string, jobs: readonly IngestionJob[]): Promise<readonly {
    visible: boolean; validUntil: number | null;
  }[]> {
    const origins = await Promise.all(jobs.map((job) => this.deps.reader.findJobSource(workspaceId, job.id)));
    return this.deps.sources.filterIngestion(actor, workspaceId, jobs.map((job, index) => ({
      sourceId: job.sourceId, origin: origins[index] ?? null, snapshotIds: job.snapshotIds
    })));
  }

  async currentAccessRevision(actor: RequestActor, workspaceId: string): Promise<number> {
    return this.deps.sources.currentAccessRevision(actor, workspaceId);
  }

  async get(actor: RequestActor, workspaceId: string, id: string): Promise<IngestionJob> {
    const job = await this.job(workspaceId, id);
    await this.access(actor, workspaceId, job, false);
    return job;
  }

  async output(actor: RequestActor, workspaceId: string, id: string): Promise<IngestionOutput> {
    const job = await this.get(actor, workspaceId, id);
    if (job.status !== "completed") throw new PlatformNotFoundError("Ingestion output not available");
    const output = await this.deps.reader.findOutput(workspaceId, id);
    if (!output) throw new PlatformNotFoundError("Ingestion output not available");
    await this.access(actor, workspaceId, job, false);
    return output;
  }

  async start(actor: RequestActor, workspaceId: string, id: string) {
    const job = await this.job(workspaceId, id);
    if (job.status !== "queued" || job.snapshotIds.length === 0) throw new PlatformConflictError("Job is not runnable");
    const updated: IngestionJob = { ...job, status: "running", currentStage: "fetching",
      startedAt: this.deps.clock.now().toISOString(), completedAt: null, error: null, progress: 10 };
    const access = await this.access(actor, workspaceId, job, true);
    await this.commit(actor, job, updated, access, null, "ingestion:start");
    return { job: updated, snapshots: access.snapshots };
  }

  async advance(actor: RequestActor, workspaceId: string, previous: IngestionJob, stage: RunningStage, progress: number) {
    const current = await this.job(workspaceId, previous.id);
    if (current.status === "cancelled") {
      await this.access(actor, workspaceId, current, false);
      return current;
    }
    if (JSON.stringify(current) !== JSON.stringify(previous) || current.status !== "running") {
      throw new PlatformConflictError("Ingestion job changed");
    }
    const updated: IngestionJob = { ...current, currentStage: stage, progress };
    await this.commit(actor, current, updated, await this.access(actor, workspaceId, current, true), null, "ingestion:advance");
    return updated;
  }

  async complete(actor: RequestActor, workspaceId: string, previous: IngestionJob, output: IngestionOutput) {
    const current = await this.job(workspaceId, previous.id);
    if (current.status === "cancelled") {
      await this.access(actor, workspaceId, current, false);
      return current;
    }
    if (JSON.stringify(current) !== JSON.stringify(previous) || current.status !== "running") {
      throw new PlatformConflictError("Ingestion job changed");
    }
    const updated: IngestionJob = { ...current, status: "completed", currentStage: "completed", progress: 100,
      completedAt: this.deps.clock.now().toISOString() };
    await this.commit(actor, current, updated, await this.access(actor, workspaceId, current, true), output, "ingestion:complete");
    return updated;
  }

  async cancel(actor: RequestActor, workspaceId: string, id: string) {
    const job = await this.job(workspaceId, id);
    const access = await this.access(actor, workspaceId, job, true);
    if (job.status === "cancelled") return job;
    if (job.status !== "queued" && job.status !== "running") throw new PlatformConflictError("Job cannot be cancelled");
    const updated: IngestionJob = { ...job, status: "cancelled", currentStage: "cancelled",
      completedAt: this.deps.clock.now().toISOString(), error: null };
    await this.commit(actor, job, updated, access, null, "ingestion:cancel");
    return updated;
  }

  async retry(actor: RequestActor, workspaceId: string, id: string) {
    const job = await this.job(workspaceId, id);
    const access = await this.access(actor, workspaceId, job, true);
    if (job.status !== "failed" && job.status !== "cancelled") throw new PlatformConflictError("Job cannot be retried");
    if (job.error && ["CONNECTOR_UNAVAILABLE", "PARTIAL_IMPORT", "IMPORT_FAILED"].includes(job.error.code)) {
      const result = await this.deps.sources.syncSource(actor, workspaceId, job.sourceId);
      if (!result.job) throw new PlatformConflictError("No ingestion job was produced by the source retry");
      return result.job;
    }
    if (!job.snapshotIds.length) throw new PlatformConflictError("Job has no source snapshots");
    const updated: IngestionJob = { ...job, status: "queued", currentStage: "queued", attempt: job.attempt + 1,
      progress: 0, error: null, startedAt: null, completedAt: null };
    await this.commit(actor, job, updated, access, null, "ingestion:retry");
    return updated;
  }

  async failRunning(previous: IngestionJob, actor: RequestActor) {
    const updated: IngestionJob = { ...previous, status: "failed", currentStage: "failed",
      error: { ...interruptedIngestionError },
      completedAt: this.deps.clock.now().toISOString() };
    const event = this.deps.audit.createEvent({ organisationId: actor.organisationId, workspaceId: previous.workspaceId,
      actorId: null, action: "ingestion:fail", resourceType: "ingestion-job", resourceId: previous.id,
      outcome: "failure", requestId: actor.requestId });
    const result = await this.deps.transactions.failRunningJob(previous, updated, event);
    if (result !== "updated" && result !== "conflict" && result !== "not_found") {
      throw new PlatformConflictError("Could not record ingestion failure");
    }
  }

  private async job(workspaceId: string, id: string) {
    const job = await this.deps.reader.findJob(workspaceId, id);
    if (!job) throw new PlatformNotFoundError("Ingestion job not found");
    return job;
  }

  async access(actor: RequestActor, workspaceId: string, job: IngestionJob, write: boolean) {
    const origin = await this.deps.reader.findJobSource(workspaceId, job.id);
    if (!origin) throw new PlatformNotFoundError("Ingestion origin not found");
    return this.deps.sources.requireIngestionAccess(actor, workspaceId, job.sourceId, origin, job.snapshotIds, write);
  }

  private async commit(actor: RequestActor, previous: IngestionJob, updated: IngestionJob,
    access: Awaited<ReturnType<IngestionService["access"]>>, output: IngestionOutput | null,
    action: "ingestion:start" | "ingestion:advance" | "ingestion:complete" | "ingestion:retry" | "ingestion:cancel") {
    const audit = this.deps.audit.createEvent({ organisationId: actor.organisationId, workspaceId: previous.workspaceId,
      actorId: actor.principalId, action, resourceType: "ingestion-job", resourceId: previous.id,
      outcome: "success", requestId: actor.requestId });
    const result = await this.deps.transactions.updateJob(previous, updated, access.source, access.snapshots,
      output, audit, access.proof, this.deps.clock);
    if (result !== "updated") throw new PlatformConflictError("Ingestion job or access changed");
  }
}

export class ExtractionFailure extends Error {}
type TimeoutEvidence = { milliseconds: number; snapshotId: string };
export function extractSnapshot(snapshot: SourceSnapshot,output: IngestionOutput,timeouts: TimeoutEvidence[]) {
  const content = snapshot.content.replace(/\r\n?/g, "\n").trim();
  output.sources.push({ snapshotId: snapshot.id, title: snapshot.title, content, sourceLocator: snapshot.sourceLocator,
    sourceRevision: snapshot.externalRevision, metadata: { ...snapshot.metadata } });
  const lines = content.split(/\n+/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  for (const line of lines.slice(0, 20)) {
    const excerpt = line.slice(0, 10000);
    output.claims.push({ statement: excerpt, snapshotId: snapshot.id, excerpt });
    const match = /timeout[^.\n]{0,80}?(\d+)\s*(ms|milliseconds?|seconds?|minutes?)/i.exec(excerpt);
    if (match) {
      const unit = match[2]!.toLowerCase();
      const factor = unit.startsWith("minute") ? 60_000 : unit.startsWith("second") ? 1_000 : 1;
      timeouts.push({ milliseconds: Number(match[1]) * factor, snapshotId: snapshot.id });
    }
  }
  for (const name of ["Checkout", "SQS", "Lambda", "Jira", "Confluence", "GitHub"]) {
    if (!new RegExp(`\\b${name}\\b`, "i").test(content)) continue;
    const existing = output.entities.find((entity) => entity.name === name);
    if (existing) existing.snapshotIds.push(snapshot.id);
    else output.entities.push({ name, snapshotIds: [snapshot.id] });
  }
}

export async function extractIngestion(job: IngestionJob, snapshots: readonly SourceSnapshot[], checkpoint: () => Promise<boolean>,
  processSnapshot: typeof extractSnapshot = extractSnapshot): Promise<IngestionOutput | null> {
  const output: IngestionOutput = { jobId: job.id, workspaceId: job.workspaceId, sources: [], claims: [],
    entities: [], contradictions: [], gaps: [], questions: [] };
  const timeouts: TimeoutEvidence[] = [];
  for (const snapshot of snapshots) {
    if (!await checkpoint()) return null;
    try { processSnapshot(snapshot,output,timeouts); }
    catch { throw new ExtractionFailure("Snapshot extraction failed"); }
  }
  if (new Set(timeouts.map((item) => item.milliseconds)).size > 1) {
    output.contradictions.push({ description: "Potential conflict: source material contains differing timeout values.",
      snapshotIds: [...new Set(timeouts.map((item) => item.snapshotId))] });
  }
  if (output.sources.some((source) => /asynchronous/i.test(source.content) &&
      /(?:not documented|missing|unknown)/i.test(source.content))) {
    output.gaps.push("The rationale for asynchronous processing is not documented.");
    output.questions.push("Why must order intake and downstream processing be asynchronous?");
  }
  return output;
}
