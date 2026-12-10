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
export async function githubDisclosureBasis(u: ExecutionUnit,kind: GitHubDisclosureRequest["kind"]) {
  const { row,scope,tx } = u;
  const limit = row.value.effectiveLimits.maxToolInvocations;
  if (!usesProtectedGitHub(row.value) || row.logicalTools > limit) fail("not_found");
  const retained = await tx.collection("exec_evidence").page(scope,{ ref: 1 },limit+1,"protected_tool_reference");
  const documents = await tx.collection("exec_invocations").page(scope,{ "value.invocationId": 1 },limit+1,"logical_invocation");
  if (documents.length !== row.logicalTools || retained.length > limit) fail("not_found");
  const invocations = new Map(documents.map(doc => {
    const entry = decode("exec_invocations",doc);
    return [entry.value.invocationId,entry] as const;
  }));
  const expected = new Set([...invocations.values()].filter(({ value }) => value.status === "succeeded" &&
    protectedGitHubRead(value.tool)).map(({ value }) => value.invocationId));

  // Retained publications own the dependency set. A successful invocation can also reveal missing evidence.
  const dependencies = [];
  const seen = new Set<string>();
  for (const raw of retained) {
    const evidence = decode("exec_evidence",raw), entry = invocations.get(evidence.invocationId);
    const invocation = entry?.value;
    if (!entry || !invocation || evidence.argumentHash !== invocation.argumentsHash ||
      evidence.ref !== "tool:"+evidence.attemptId) fail("not_found");
    const protectedRead = protectedGitHubRead(invocation.tool);
    if (protectedRead !== Boolean(evidence.githubSeal)) fail("not_found");
    if (!protectedRead) {
      if (invocation.status !== "succeeded") fail("not_found");
      continue;
    }
    if (seen.has(evidence.invocationId)) fail("not_found");
    seen.add(evidence.invocationId);
    expected.delete(evidence.invocationId);
    const stored = await tx.collection("exec_attempts").findOne({ ...scope,"value.invocationId": evidence.invocationId,
      "value.attemptId": evidence.attemptId });
    if (!stored) fail("not_found");
    const attempt = decode("exec_attempts",stored);
    const receipt = attempt.value;
    if (!attempt.githubReadPin || attempt.outcome?.effect !== "completed" || receipt.evidence?.effect !== "completed" ||
      evidence.attemptId !== receipt.attemptId || attempt.outcome.resultRef !== evidence.ref) fail("not_found");
    const approval = await tx.collection("exec_approvals").findOne({ ...scope,"value.binding.invocationId": invocation.invocationId,
      "value.status": "consumed" });
    const accepted = approval && decode("exec_approvals",approval).value;
    if (accepted && (!accepted.consumption || !sameToolAttemptReceipt(accepted.consumption.receipt,receipt))) fail("not_found");
    dependencies.push({ invocationId: invocation.invocationId,tool: invocation.tool,receipt,
      stamp: fingerprint([entry,attempt,accepted,evidence]) });
  }
  if (expected.size) fail("not_found");
  const state = new IamState(tx,scope.organisationId);
  const mode = await state.one("workspace_modes",{ workspaceId: scope.workspaceId,status: "active" });
  if (!mode) fail("not_found");
  // Appending a checkpoint can advance the trace while the graph waits for that same
  // checkpoint. Graph readers pin the dependency set and their own immutable selector.
  const journal = kind === "trace" ? [row.eventHead,row.traceHead] : null;
  const digest = fingerprint([scope,row.value.revision,row.epoch,journal,row.dependencyPin,
    await state.revision(),mode.mode,mode.authorityRevision,mode.dependencyRevision,dependencies]);
  return { digest, dependencies };
}
