import { interruptedIngestionError,type AuditEvent,type IngestionJob } from "@agentcontext/domain";
import type { PlatformWriteResult } from "@agentcontext/ports";
import type { MongoInfrastructure } from "./connection";
import { PersistenceError } from "./errors";
import { KnowledgeRows,requireState,same } from "./knowledge-state";
import { advanceGitHubWorkspaceContent, fenceGitHubOrganisation, gitHubWorkspaceContentRevision } from "./github-iam-fence";
import { appendAudit } from "./records";
import { fingerprint,type Attribution } from "./schema";

// Minted inside the controlled processor from a successful protected stage or an authorised resume.
export interface AdmittedStage {
  actor: Readonly<Attribution>;
  requestId: string;
  jobId: string;
  sourceId: string;
  attempt: number;
  stageRevision: number;
  stageOperationId: string;
  admissionOperationId: string;
  bindingVersion: number;
  priorDigest: string;
}
export function prepareFailure(stage: AdmittedStage,previous: IngestionJob,updated: IngestionJob,audit: AuditEvent) {
  const admitted = structuredClone(stage), prior = structuredClone(previous), next = structuredClone(updated), event = structuredClone(audit);
  const { actor,requestId, ...origin } = admitted;
  requireState(prior.status === "running" && prior.workspaceId === actor.workspaceId && prior.id === origin.jobId &&
    prior.sourceId === origin.sourceId && prior.attempt === origin.attempt && fingerprint(prior) === origin.priorDigest &&
    next.completedAt && Number.isFinite(Date.parse(next.completedAt)) && Date.parse(next.completedAt) >= Date.parse(prior.startedAt!) &&
    same(next,{ ...prior,status: "failed",currentStage: "failed",completedAt: next.completedAt,
      error: interruptedIngestionError }) &&
    event.organisationId === actor.organisationId && event.workspaceId === actor.workspaceId && event.actorId === null &&
    event.action === "ingestion:fail" && event.resourceType === "ingestion-job" && event.resourceId === prior.id &&
    event.outcome === "failure" && event.requestId === requestId && same(event.metadata,{}) &&
    Number.isFinite(Date.parse(event.timestamp)) && Date.parse(event.timestamp) >= Date.parse(next.completedAt));
  const scope = { organisationId: actor.organisationId,workspaceId: actor.workspaceId };
  const id = fingerprint(["ingestion:fail",scope,prior.id,prior.attempt]);
  const hash = fingerprint({ admitted,next,event });
  const receipt = { id,action: "job-fail",principalId: actor.principalId,sessionId: actor.sessionId,fingerprint: hash,
    failure: { ...origin,requestId,auditId: event.id,completedAt: next.completedAt } };
  // This detached observation can only install its original outcome. Recovery may use another client.
  return async (runtime: MongoInfrastructure): Promise<PlatformWriteResult> => {
    try {
      await runtime.transaction("knowledge-job-fail",async tx => {
        const rows = new KnowledgeRows(tx,scope);
        const observed = await rows.one("knowledge_receipts",{ id });
        if (observed) { requireState(observed.fingerprint === hash); return; }
        const job = await rows.one("knowledge_jobs",{ id: prior.id,revision: origin.stageRevision,
          stageOperationId: origin.stageOperationId,bindingVersion: origin.bindingVersion });
        requireState(job && same(job.value,prior));
        if (origin.admissionOperationId === origin.stageOperationId) {
          requireState(await rows.one("knowledge_receipts",{ id: origin.stageOperationId,action: "job-update",
            principalId: actor.principalId,sessionId: actor.sessionId }));
          requireState(await tx.collection("audit_events").findOne({ ...scope,id: origin.stageOperationId,requestId,
            action: { $in: ["ingestion:start","ingestion:advance"] },resourceType: "ingestion-job",resourceId: prior.id,actorId: actor.principalId,outcome: "success" }));
        } else {
          const { admissionOperationId,...stageIdentity } = origin;
          requireState(await rows.one("knowledge_receipts",{ id: admissionOperationId,action: "job-resume",
            fingerprint: fingerprint({ action: "job-resume",command: { ...stageIdentity,requestId },audit: [] }),
            principalId: actor.principalId,sessionId: actor.sessionId }));
        }
        await rows.replace("knowledge_jobs",job.id,job.revision,{ ...job,value: next,updatedBy: null,updatedAt: event.timestamp });
        await appendAudit(tx,event);
        await rows.insert("knowledge_receipts",receipt);
        // Invalidate concurrent protected snapshots without consulting or renewing the initiating session.
        const content = await gitHubWorkspaceContentRevision(tx,scope);
        if (content === undefined) {
          const fence = await tx.collection("workspace_modes").updateOne({ ...scope,schemaVersion: 1,
            dependencyRevision: { $lt: Number.MAX_SAFE_INTEGER } },{ $inc: { dependencyRevision: 1 } });
          requireState(fence.modifiedCount === 1);
        } else {
          await fenceGitHubOrganisation(tx,scope.organisationId);
          await advanceGitHubWorkspaceContent(tx,scope,content);
        }
      });
      return "updated";
    } catch (error) {
      if (error instanceof PersistenceError && error.code === "unknown_outcome") {
        if (await runtime.readRecoveryReceipt(tx => new KnowledgeRows(tx,scope).one("knowledge_receipts",{ id,fingerprint: hash }))) return "updated";
      }
      if (error instanceof PersistenceError && ["conflict","duplicate","write_conflict"].includes(error.code)) return "conflict";
      throw error;
    }
  };
}
