import { githubReadId, githubDisclosureRequest, type githubDisclosureDecision } from "@agentcontext/contracts/github-reads";
import { githubRepositoryCheckTool } from "@agentcontext/contracts/github-setup";
import { sameToolAttemptReceipt, type ExecutionRecord } from "@agentcontext/domain/execution";
import type { VersionedReference } from "@agentcontext/domain";
import type { z } from "zod";
import { fail } from "./errors";
import { IamState } from "./iam-state";
import type { ExecutionUnit } from "./execution-unit";
import { decode, fingerprint, type Attribution } from "./schema";

export const protectedGitHubRead = (tool: VersionedReference) => githubReadId(tool.id) && tool.id !== githubRepositoryCheckTool.id;
export const usesProtectedGitHub = (execution: ExecutionRecord) => execution.compositionSnapshot.tools.some(binding => protectedGitHubRead(binding.tool));
export type GitHubDisclosureRequest = z.output<typeof githubDisclosureRequest>;
export type GitHubDisclosureChannel = (request: GitHubDisclosureRequest) => Promise<z.output<typeof githubDisclosureDecision>>;
export const githubDisclosureRequestDigest = (actor: Attribution, request: GitHubDisclosureRequest) => fingerprint([actor,request]);

/** Both sides resolve the same durable, bounded dependency set. No protected values leave this boundary. */
export async function githubDisclosureBasis(u: ExecutionUnit) {
  const { row,scope,tx } = u;
  const limit = row.value.effectiveLimits.maxToolInvocations;
  if (!usesProtectedGitHub(row.value) || row.logicalTools > limit) fail("not_found");
  const documents = await tx.collection("exec_invocations").page(scope,{ "value.invocationId": 1 },limit+1);
  if (documents.length !== row.logicalTools) fail("not_found");
  const dependencies = [];
  for (const doc of documents) {
    const invocation = decode("exec_invocations",doc).value;
    if (invocation.status !== "succeeded" || !protectedGitHubRead(invocation.tool)) continue;
    const [stored] = await tx.collection("exec_attempts").page({ ...scope,"value.invocationId": invocation.invocationId },
      { "value.ordinal": -1 },1);
    if (!stored) fail("not_found");
    const attempt = decode("exec_attempts",stored);
    const receipt = attempt.value;
    if (!attempt.githubReadPin || attempt.outcome?.effect !== "completed" || receipt.evidence?.effect !== "completed" ||
        attempt.outcome.resultRef !== "tool:"+receipt.attemptId) fail("not_found");
    const rawEvidence = await tx.collection("exec_evidence").findOne({ ...scope,invocationId: invocation.invocationId,
      attemptId: receipt.attemptId,ref: attempt.outcome.resultRef });
    const approval = await tx.collection("exec_approvals").findOne({ ...scope,"value.binding.invocationId": invocation.invocationId,
      "value.status": "consumed" });
    if (!rawEvidence) fail("not_found");
    const evidence = decode("exec_evidence",rawEvidence);
    if (evidence.argumentHash !== invocation.argumentsHash) fail("not_found");
    const accepted = approval && decode("exec_approvals",approval).value;
    if (accepted && (!accepted.consumption || !sameToolAttemptReceipt(accepted.consumption.receipt,receipt))) fail("not_found");
    dependencies.push({ invocationId: invocation.invocationId,receipt,
      stamp: fingerprint([invocation,attempt,accepted,evidence]) });
  }
  const state = new IamState(tx,scope.organisationId);
  const mode = await state.one("workspace_modes",{ workspaceId: scope.workspaceId,status: "active" });
  if (!mode) fail("not_found");
  const digest = fingerprint([scope,row.value.revision,row.epoch,row.eventHead,row.traceHead,row.dependencyPin,
    await state.revision(),mode.mode,mode.authorityRevision,mode.dependencyRevision,dependencies]);
  return { digest, dependencies };
}
