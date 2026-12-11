import type { KeyObject } from "node:crypto";
import type { ActionIdentity } from "@agentcontext/credential-management";
import type { VersionedReference } from "@agentcontext/domain";
import type { MongoCredentialLifecycle } from "./credential-lifecycle";
import { IamState } from "./iam-state";
import { CheckpointJsonDto, ToolAttemptOutcomeDto, ToolAttemptReceiptDto, ToolInvocationIntentDto, ToolOutcomeEvidenceDto } from "@agentcontext/contracts/execution";
import { NativeGraphEnvelopeDto, RuntimeGraphStateDto } from "@agentcontext/contracts/graph-runtime";
import { InvestigationReportDto } from "@agentcontext/contracts/investigation";
import {
  IndependentJiraTaskIssueDto, IndependentJiraTaskMutationDto, IndependentJiraTaskProviderOutcomeDto, JiraEffectDto,
  type IndependentJiraTaskMutation, type IndependentJiraTaskOutcome, type IndependentJiraTaskProviderOutcome
} from "@agentcontext/contracts/jira-write";
import { ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";
import { githubId, githubRepositoryCheckArguments, githubRepositoryCheckTool } from "@agentcontext/contracts/github-setup";
import { githubReadCatalogue,githubReadCapability,githubReadId,githubReadVersion,type GitHubReadId } from "@agentcontext/contracts/github-reads";
import { isProtectedAwsInvestigation, lambdaToolContracts, lambdaToolOperation } from "@agentcontext/contracts/lambda-tools";
import { canonicalJson, isIndependentJiraTaskCreation, isJiraCreate, lambdaSdkDataset, sameWriteOperation, sha256, type ConsumedWriteOperation, type HumanApproval, type ModelJson, type ModelJsonObject, type WorkspaceRole } from "@agentcontext/domain";
import { sameToolAttemptReceipt, toolOperationKey, toolRecoveryDecision, type ExecutionFence, type ExecutionRecord, type ToolAttemptOutcome,
  type ToolAttemptReceipt, type ToolInvocationBudget, type ToolInvocationIntent, type ToolInvocationRecord, type ToolInvocationResource } from "@agentcontext/domain/execution";
import { fail } from "./errors";
import { appendAudit } from "./records";
import type { MongoExecutionStore } from "./execution-store";
import { captureFence,executionScope,issueSecret,originalExecution,next,policyEpoch,unit,type ExecutionUnit } from "./execution-unit";
import { decode, fingerprint, parse, type Attribution } from "./schema";
import type { TransactionBudget, TransactionContext } from "./transaction";
import type { DurableToolEffects, ProtectedReadDispatch, ProtectedToolResult, ProviderWriteAdapter } from "@agentcontext/ports/execution";
import { protectedGitHubRead } from "./github-execution-disclosure";
import { authenticGitHubEvidence,sealGitHubEvidence } from "./github-evidence";
import { authenticAwsProjection, type AwsProjectionSeal, type AwsProjectionSigner, type AwsProjectionTrust } from "./aws-projection";

type ProtectedActionScope = { provider: "aws"; connectorId: string; resourceId: string; region: string;
  sdk?: { observedAt: string; members: ToolInvocationResource["members"] } } |
  { provider: "github"; connectorId: string; repositoryId: number; configurationPin: string };

function budget(u: ExecutionUnit): ToolInvocationBudget {
  const { row } = u;
  return { logicalLimit: row.value.effectiveLimits.maxToolInvocations,retryLimit: row.value.effectiveLimits.maxRetries,
    logicalInvocations: row.logicalTools,dispatchAttempts: row.attempts,retries: row.retries };
}
async function auditTool(u: ExecutionUnit,r: ToolInvocationRecord,receipt: ToolAttemptReceipt,action: string,observationId?: string) {
  await appendAudit(u.tx,{ id: observationId ?? "tool-"+fingerprint([u.scope,receipt.attemptId,action]),organisationId: u.scope.organisationId,
    workspaceId: u.scope.workspaceId,actorId: u.row.principalId,requestId: u.row.value.correlationId,resourceType: "tool",resourceId: r.tool.id,
    action,outcome: "success",timestamp: new Date(u.now).toISOString(),metadata: { correlationId: u.row.value.correlationId } });
}
async function readInvocation(u: ExecutionUnit, invocationId: string) {
  const doc = await u.tx.collection("exec_invocations").findOne({ ...u.scope,"value.invocationId": invocationId });
  if (!doc) return null;
  const { value: record,credentialPin } = decode("exec_invocations",doc);
  const attempts = (await u.tx.collection("exec_attempts").page({ ...u.scope,"value.invocationId": invocationId },{ "value.ordinal": 1 },12))
    .map(a => decode("exec_attempts",a).value);
  if (attempts.length > 11 || attempts.some((a,i) => a.ordinal !== i+1 || a.attemptId !== invocationId+":a"+(i+1))) fail("invalid_record");
  return { record: { ...record,attempts },credentialPin };
}
export async function invocation(u: ExecutionUnit, invocationId: string) {
  return (await readInvocation(u,invocationId))?.record ?? null;
}

type AdmittedInvocation = NonNullable<Awaited<ReturnType<typeof readInvocation>>>;
function protectedAwsOperation(u: ExecutionUnit, admitted: AdmittedInvocation) {
  // The credential pin also identifies SDK reads admitted directly by the protected workload.
  if (admitted.credentialPin || isProtectedAwsInvestigation(u.row.value.compositionSnapshot))
    return lambdaToolOperation(admitted.record.tool);
}

async function replace(u: ExecutionUnit, r: ToolInvocationRecord, status: ToolInvocationRecord["status"]) {
  const { attempts: _history,...metadata } = r;
  const value = { ...metadata,status,updatedAt: new Date(u.now).toISOString(),revision: next(r.revision) };
  const row = decode("exec_invocations",{ ...u.scope,schemaVersion: 1,value });
  if (!(await u.tx.collection("exec_invocations").updateOne({ ...u.scope,"value.invocationId": r.invocationId,"value.revision": r.revision },{ $set: { value: row.value } })).matchedCount) fail("conflict");
  return value.revision;
}
export type ToolCheck = (u: ExecutionUnit, intent: ToolInvocationIntent, stage: "admission" | "claim" | "issue" | "result") =>
  Promise<{ validUntil: number; approvalRequired: boolean }>;
export async function closeRunningAttempts(u: ExecutionUnit) {
  // Updating each matching status removes it from the next page, in the same bounded transaction.
  for (;;) {
    const docs = await u.tx.collection("exec_invocations").page({ ...u.scope,"value.status": "running" },{ "value.invocationId": 1 },16);
    for (const doc of docs) {
      const r = (await invocation(u,decode("exec_invocations",doc).value.invocationId))!, a = r.attempts.at(-1);
      if (!a) fail("invalid_record");
      const filter = { ...u.scope,"value.invocationId": r.invocationId,"value.ordinal": a.ordinal,outcome: null };
      const original = decode("exec_attempts",await u.tx.collection("exec_attempts").findOne(filter));
      const observed = original.issuedAt ? { effect: "unknown",code: "unobserved" } as const : { effect: "not-executed",code: "not-dispatched" } as const;
      const completedAt = original.issuedAt ? null : new Date(u.now).toISOString();
      await u.tx.collection("exec_attempts").replaceOne(filter,decode("exec_attempts",{ ...original,outcome: observed,value: { ...a,completedAt,evidence: observed } }));
      await replace(u,r,original.issuedAt ? "outcome-unknown" : "failed");
      await u.activity(original.issuedAt ? "tool-outcome-unknown" : "tool-failed",a.ordinal);
    }
    if (docs.length < 16) return;
  }
}
function issueBinding(r: ToolInvocationRecord, receipt: ToolAttemptReceipt, approvalId: string | null) {
  const { invocationId,attemptId,ordinal,fence } = receipt;
  return fingerprint([{ invocationId,attemptId,ordinal,fence },r.principalId,r.graph,r.tool,r.connectorId,r.resource,r.argumentsHash,r.idempotencyKey,approvalId]);
}

async function selectExecutionCredential(u: Pick<ExecutionUnit,"tx" | "row">, actor: Attribution, credentials: MongoCredentialLifecycle,
  r: ToolInvocationRecord, capability: string, requestedRevision?: number, disclosure = false) {
  const resource = r.resource;
  if (!r.connectorId || !resource) fail("not_found");
  const configured = u.row.value.compositionSnapshot.connectorBindings.find(b => b.connectorId === r.connectorId);
  const members = [resource, ...(resource.members ?? []).filter(member => member.id !== resource.id || member.region !== resource.region)];
  if (!configured?.requiredCapabilities.includes(capability) || members.some(member => !configured.resourceIds.includes(member.id) ||
    (member.region !== undefined && !configured.regions?.some(region => region === member.region)))) fail("not_found");
  const state = new IamState(u.tx,actor.organisationId);
  const mode = await state.one("workspace_modes",{ workspaceId: actor.workspaceId,status: "active" });
  const connector = mode && await state.one("connector_activations",{ workspaceId: actor.workspaceId,id: r.connectorId,mode: mode.mode,status: "active" });
  if (!mode || !connector) fail("not_found");
  const credential = await state.one("connector_credentials",{ "binding.workspaceId": mode.mode === "managed" ? null : actor.workspaceId,
    "binding.connectorId": r.connectorId,"binding.originId": connector.originId,revokedAt: null,
    ...(requestedRevision !== undefined && { revision: requestedRevision }) });
  if (!credential) fail("not_found");
  const revision = credential.revision;
  const uses = members.map(member => ({ providerResourceId: member.id,region: member.region ?? null,
    capability,credentialVersion: revision,purpose: "interactive" as const }));
  // The Logs adapter must confirm the function still uses its verified conventional group.
  if (lambdaToolOperation(r.tool) === "logs") {
    const configuration = lambdaToolContracts.configuration;
    if (!configured.requiredCapabilities.includes(configuration.capability) ||
        !u.row.value.compositionSnapshot.tools.some(binding => binding.connectorId === r.connectorId &&
          binding.tool.id === configuration.id && binding.tool.version === configuration.version)) fail("not_found");
    uses.push({ providerResourceId: resource.id,region: resource.region ?? null,capability: configuration.capability,
      credentialVersion: revision,purpose: "interactive" });
  }
  const [first,...related] = uses;
  const selected = u.row.value.background ?
    await credentials.activeTask(u.tx,actor,u.row.value,r.connectorId,uses,revision,disclosure) :
    await credentials.active(actor,credential.binding,first!,u.tx,related);
  return { ...selected,credentialId: credential.credentialId,inventoryRevision: connector.revision };
}
function awsCacheAuthority(epoch: number, approvalId: string | null, selection: Awaited<ReturnType<typeof selectExecutionCredential>>) {
  const { aws,reference,credential,policy,grants } = selection;
  if (!aws) fail("not_found");
  const { authorityRevision,...providerPin } = aws;
  return fingerprint(["aws-tool-authority-v1",selection.use.purpose === "background" ? providerPin : { ...providerPin,authorityRevision },
    reference,credential,policy,[...grants].sort((a,b) => a.id.localeCompare(b.id)),epoch,approvalId]);
}

function awsResultPin(r: ToolInvocationRecord, epoch: number, approvalId: string | null,
  selection: Awaited<ReturnType<typeof selectExecutionCredential>>) {
  return fingerprint(["aws-tool-result-v1",awsCacheAuthority(epoch,approvalId,selection),selection.use,
    r.tool,r.connectorId,r.resource,r.argumentsHash]);
}

type ProjectionAttempt = ReturnType<typeof decode<"exec_attempts">>;
type ProjectionEvidence = ReturnType<typeof decode<"exec_evidence">>;

function githubEvidenceIdentity(u: Pick<ExecutionUnit,"scope" | "row">, r: ToolInvocationRecord, attempt: ProjectionAttempt,
  credentialPin: string | undefined, pin: NonNullable<ProjectionAttempt["githubReadPin"]>, approvalId: string | null, value: unknown) {
  const { invocationId,attemptId,ordinal,fence } = attempt.value;
  if (!credentialPin || !attempt.issuedAt || !attempt.issueDigest ||
      attempt.issueBinding !== issueBinding(r,attempt.value,approvalId)) fail("not_found");
  return [u.scope,u.row.principalId,u.row.sessionId,{ invocationId,attemptId,ordinal,fence },r.tool,r.connectorId,r.resource,
    r.argumentsHash,credentialPin,pin,approvalId,attempt.issuedAt,attempt.issueDigest,attempt.issueBinding,fingerprint(value)];
}
export type AwsDisclosureAuthority = { role: WorkspaceRole; validUntil: number };
export type SignedAwsDisclosure = {
  trust: AwsProjectionTrust; invocationLimit: number; check: ToolCheck; authority: AwsDisclosureAuthority;
};

async function consumedApproval(tx: TransactionContext, scope: ExecutionUnit["scope"], r: ToolInvocationRecord,
  receipt: ToolAttemptReceipt, epoch: number) {
  const approval = await new IamState(tx,scope.organisationId).one("exec_approvals",{
    ...scope,"value.binding.invocationId": r.invocationId,"value.status": "consumed"
  });
  const value = approval?.value;
  if (!value?.consumption || !sameToolAttemptReceipt(value.consumption.receipt,receipt) ||
      value.epoch !== epoch || value.binding.argumentHash !== r.argumentsHash) fail("not_found");
  return value;
}
function projectionIdentity(u: Pick<ExecutionUnit,"scope" | "row">, r: ToolInvocationRecord,
  attempt: ProjectionAttempt, credentialPin: string | undefined, approvalId: string | null, value: unknown) {
  const { invocationId,attemptId,ordinal,fence } = attempt.value;
  if (!credentialPin || !attempt.issuedAt || !attempt.issueDigest ||
      attempt.issueBinding !== issueBinding(r,attempt.value,approvalId)) fail("not_found");
  return [u.scope,u.row.principalId,u.row.sessionId,{ invocationId,attemptId,ordinal,fence },
    r.tool,r.argumentsHash,r.connectorId,r.resource,credentialPin,approvalId,
    attempt.issuedAt,attempt.issueDigest,attempt.issueBinding,fingerprint(value)];
}

async function verifyStoredAwsProjection(u: Pick<ExecutionUnit,"tx" | "scope" | "row" | "now">, r: ToolInvocationRecord,
  credentialPin: string | undefined, approvalId: string | null, entry: ProjectionEvidence,
  trust?: AwsProjectionTrust, original?: ProjectionAttempt) {
  const seal = entry.awsProjection;
  if (!seal && !trust) return;
  if (!seal || !trust || seal.revision !== r.revision - 1 || seal.issuedAt > u.now) fail("not_found");
  const attempt = original ?? await new IamState(u.tx,u.scope.organisationId).one("exec_attempts",{
    ...u.scope,"value.invocationId": r.invocationId,"value.attemptId": entry.attemptId
  });
  if (r.status !== "succeeded" || !attempt || entry.invocationId !== r.invocationId || entry.argumentHash !== r.argumentsHash ||
      attempt.value.invocationId !== r.invocationId || attempt.value.attemptId !== entry.attemptId ||
      entry.ref !== "tool:"+entry.attemptId || attempt.value.evidence?.effect !== "completed" || attempt.reconciliation ||
      attempt.outcome?.effect !== "completed" || attempt.outcome.resultRef !== entry.ref ||
      !attempt.value.completedAt || Date.parse(attempt.value.completedAt) < seal.issuedAt ||
      Date.parse(attempt.value.completedAt) >= seal.expiresAt ||
      !authenticAwsProjection(trust,projectionIdentity(u,r,attempt,credentialPin,approvalId,entry.value),seal)) fail("not_found");
}

type ReportCitation = ReturnType<typeof InvestigationReportDto.parse>["evidence"][number];
type EvidenceAssociation = Pick<ReportCitation,"tool" | "invocationId" | "attemptId" | "resultRef" | "resource" | "window" | "dataset">;

async function verifyAwsReport(u: ExecutionUnit, refs: Map<string,EvidenceAssociation>, inventory: ReadonlySet<string>) {
  const doc = await new IamState(u.tx,u.scope.organisationId).one("exec_content",{ ...u.scope,kind: "result",epoch: u.row.epoch });
  const parsed = InvestigationReportDto.safeParse(doc?.value);
  if (!parsed.success) fail("not_found");
  const report = parsed.data;
  if (report.executionId !== u.scope.executionId || report.observedAt !== u.row.value.createdAt ||
      report.mode !== "simulated-graph" || !refs.size || !report.evidence.length) fail("not_found");
  const cited = new Map<string,ReportCitation>(), used = new Set<string>();
  for (const item of report.evidence) {
    const { id,...binding } = item;
    if (cited.has(id) || used.has(item.resultRef) || fingerprint(refs.get(item.resultRef) ?? null) !== fingerprint(binding))
      fail("not_found");
    cited.set(id,item);
    used.add(item.resultRef);
  }
  const links = [...report.observations,...report.hypotheses,...report.comparisons,...report.charts].flatMap(item => item.evidence);
  if (links.some(id => !cited.has(id)) || report.citations.length !== 0 ||
      report.charts.some(chart => chart.evidence.some(id => {
        const item = cited.get(id);
        return !item || lambdaToolOperation(item.tool) !== "metrics" ||
          fingerprint(item.resource) !== fingerprint(chart.resource) || fingerprint(item.window) !== fingerprint(chart.window);
      })) || report.resources.some(resource => !inventory.has(fingerprint(resource)))) fail("not_found");
}

async function signedAwsDependencies(u: ExecutionUnit, actor: Attribution, credentials: MongoCredentialLifecycle, cfg: SignedAwsDisclosure) {
  const { scope,tx,row,now } = u;
  // Read every retained evidence row. Mutable invocation states and report references can only
  // corroborate this set. Neither can select which persisted observations receive authorization.
  const limit = Math.min(cfg.invocationLimit,256);
  const evidence = await tx.collection("exec_evidence").page(scope,{ ref: 1 },limit+1,"protected_tool_reference");
  const invocations = await tx.collection("exec_invocations").page(scope,{ "value.invocationId": 1 },limit+1,"logical_invocation");
  if (evidence.length > limit || invocations.length > limit || invocations.length !== row.logicalTools ||
      invocations.length > row.value.effectiveLimits.maxToolInvocations) fail("not_found");
  const succeeded = new Map(invocations.map(doc => decode("exec_invocations",doc))
    .filter(doc => doc.value.status === "succeeded").map(doc => [doc.value.invocationId,doc]));
  if (succeeded.size !== evidence.length) fail("not_found");
  const refs = new Map<string,EvidenceAssociation>(), inventory = new Set<string>();
  let until = cfg.authority.validUntil;
  const epoch = await policyEpoch(tx,scope);
  for (const doc of evidence) {
    const entry = decode("exec_evidence",doc);
    const original = succeeded.get(entry.invocationId);
    if (!original) fail("not_found");
    succeeded.delete(entry.invocationId);
    const r = { ...original.value,attempts: [] };
    const op = lambdaToolOperation(r.tool);
    if (!op || !original.credentialPin || r.principalId !== row.principalId || r.effect !== "read-only") fail("not_found");
    const [raw] = await tx.collection("exec_attempts").page({ ...scope,"value.invocationId": r.invocationId },
      { "value.ordinal": -1 },1,"invocation_attempt");
    if (!raw) fail("not_found");
    const attempt = decode("exec_attempts",raw);
    const decision = await cfg.check(u,r,"result");
    const approvalId = decision.approvalRequired ? (await consumedApproval(tx,scope,r,attempt.value,epoch)).id : null;
    await verifyStoredAwsProjection(u,r,original.credentialPin,approvalId,entry,cfg.trust,attempt);
    const contract = lambdaToolContracts[op];
    const output = contract.output.safeParse(entry.value);
    if (!output.success || output.data.dataset !== lambdaSdkDataset || output.data.synthetic ||
        output.data.observedAt !== row.value.createdAt || fingerprint(output.data.tool) !== fingerprint(r.tool)) fail("not_found");
    const selected = await selectExecutionCredential(u,actor,credentials,r,contract.capability,undefined,true);
    if (original.credentialPin !== awsResultPin(r,epoch,approvalId,selected)) fail("not_found");
    if ("functions" in output.data) {
      for (const item of output.data.functions) inventory.add(fingerprint(item.resource));
    }
    refs.set(entry.ref,{ invocationId: r.invocationId,attemptId: attempt.value.attemptId,resultRef: entry.ref,
      tool: r.tool,dataset: output.data.dataset,resource: "resource" in output.data ? output.data.resource : null,
      window: "window" in output.data ? output.data.window : null });
    until = Math.min(until,selected.validUntil,decision.validUntil);
  }
  if (row.value.status === "succeeded") await verifyAwsReport(u,refs,inventory);
  if (now >= until) fail("not_found");
  return until;
}

/** Historical graph reports depend on every original scoped read retained in their execution. */
export async function currentAwsToolDisclosure(tx: TransactionContext,actor: Attribution,execution: ExecutionRecord,
  credentials: MongoCredentialLifecycle,now: number,signed?: SignedAwsDisclosure) {
  const scope = executionScope(execution);
  const row = await new IamState(tx,actor.organisationId).one("exec_records",scope);
  if (!row || row.principalId !== actor.principalId || execution.trigger && !execution.background) fail("not_found");
  if (signed) {
    const trustedRow = { ...row,authorityRole: signed.authority.role,authorityUntil: signed.authority.validUntil };
    return signedAwsDependencies(unit(tx,trustedRow,now),actor,credentials,signed);
  }
  const limit = execution.effectiveLimits.maxToolInvocations;
  const invocations = await tx.collection("exec_invocations").page({ ...scope,"value.status": "succeeded" },{ "value.invocationId": 1 },limit+1);
  if (invocations.length > limit) fail("invalid_record");
  const epoch = await policyEpoch(tx,scope);
  let until = Number.MAX_SAFE_INTEGER;
  for (const raw of invocations) {
    const { value: r,credentialPin } = decode("exec_invocations",raw);
    const op = lambdaToolOperation(r.tool);
    if (!op || r.effect !== "read-only") fail("invalid_record");
    const approval = await new IamState(tx,actor.organisationId).one("exec_approvals",{ ...scope,"value.binding.invocationId": r.invocationId,
      "value.status": "consumed" });
    const selected = await selectExecutionCredential({ tx,row },actor,credentials,{ ...r,attempts: [] },lambdaToolContracts[op].capability,undefined,true);
    if (!credentialPin || credentialPin !== awsResultPin({ ...r,attempts: [] },epoch,approval?.value.id ?? null,selected)) fail("not_found");
    until = Math.min(until,selected.validUntil);
  }
  if (now >= until) fail("not_found");
  return until;
}

/** The trusted gateway resolves schemas and resource selection. Recheck policy and connector authority at issue and publication. */
export class MongoExecutionTools implements DurableToolEffects {
  readonly #issued = new Map<string,string>();
  readonly #protectedResults = new Map<string,{ digest: string; expiresAt: number; seal?: AwsProjectionSeal }>();
  readonly readProtected?: ProtectedReadDispatch | undefined;
  readonly #fence: ExecutionFence;
  private get fence() { return this.#fence; }
  constructor(private readonly store: MongoExecutionStore,fence: ExecutionFence,private readonly check: ToolCheck,
    private readonly awsCredentials?: MongoCredentialLifecycle,readProtected?: ProtectedReadDispatch,
    private readonly githubResult?: { lifecycle: MongoCredentialLifecycle; configurationPin: string;
      evidenceKeys: { privateKey: KeyObject; publicKey: KeyObject } },
    remoteProtected?: (request: Parameters<ProtectedReadDispatch>[0],signal: AbortSignal) =>
      Promise<{ value: ModelJson; issueProof: string; seal: AwsProjectionSeal }>,
    private readonly projectionTrust?: AwsProjectionTrust,
    private readonly authorizeRemotePublication?: () => Promise<void>) {
    if (remoteProtected && (readProtected || !projectionTrust)) fail("invalid_input");
    this.#fence = captureFence(fence);
    this.readProtected = (readProtected || remoteProtected) && (async (request,signal) => {
      const { attemptId,fence } = request.receipt;
      const expiresAt = this.store.clock.now().getTime() + Math.min(request.timeoutMs,30_000);
      if (fingerprint(fence) !== fingerprint(this.fence)) fail("conflict");
      let value: unknown, seal: AwsProjectionSeal | undefined;
      if (remoteProtected) {
        const result = await remoteProtected(request,signal);
        signal.throwIfAborted();
        this.#issued.set(attemptId,result.issueProof);
        value = result.value;
        seal = result.seal;
      } else value = await readProtected!(request,signal);
      signal.throwIfAborted();
      if (!this.#issued.has(attemptId) || this.store.clock.now().getTime() >= expiresAt) fail("timeout");
      this.#protectedResults.set(attemptId,{ digest: fingerprint(value),expiresAt,...(seal && { seal }) });
      return value;
    });
  }

  /** Sign only the exact value returned by the protected provider dispatch. */
  async protectedProjection(receipt: ToolAttemptReceipt,value: unknown,budget: TransactionBudget,sign: AwsProjectionSigner) {
    const issueProof = this.#issued.get(receipt.attemptId), projection = this.#protectedResults.get(receipt.attemptId);
    if (fingerprint(receipt.fence) !== fingerprint(this.fence) || !issueProof || !projection || projection.seal ||
        projection.digest !== fingerprint(value) || this.store.clock.now().getTime() >= projection.expiresAt) fail("conflict");
    const seal = await this.work(async u => {
      const admitted = await readInvocation(u,receipt.invocationId);
      const r = admitted?.record, attempt = r?.attempts.at(-1);
      if (!admitted || !r || !attempt || !protectedAwsOperation(u,admitted) || r.status !== "running" ||
          !sameToolAttemptReceipt(attempt,receipt) || u.now >= projection.expiresAt) fail("conflict");
      return this.guarded(u,r,"result",async (required,policyUntil) => {
        const approved = required ? await this.approved(u,r,receipt,true) : null;
        const parsed = parse(CheckpointJsonDto,value);
        await this.validateAwsResult(u,admitted,parsed,approved?.id ?? null);
        const issued = await new IamState(u.tx,u.scope.organisationId).one("exec_attempts",{
          ...u.scope,"value.attemptId": receipt.attemptId,outcome: null,issueDigest: fingerprint(issueProof)
        });
        const issuedAt = this.store.clock.now().getTime();
        const expiresAt = Math.min(projection.expiresAt,policyUntil,approved ? Date.parse(approved.expiresAt) : Infinity);
        if (!issued || !sameToolAttemptReceipt(issued.value,receipt) || issuedAt >= expiresAt) fail("conflict");
        return sign(projectionIdentity(u,r,issued,admitted.credentialPin,approved?.id ?? null,parsed),
          { schemaVersion: 1,revision: r.revision,issuedAt,expiresAt });
      });
    },budget);
    return { issueProof,value,seal };
  }
  private work<T>(fn: (u: ExecutionUnit) => Promise<T>,budget?: TransactionBudget) {
    return this.store.withExecution(this.fence.executionId,"tool",fn,this.fence,undefined,budget);
  }
  private async guarded<T>(u: ExecutionUnit,r: ToolInvocationIntent,stage: Parameters<ToolCheck>[2],fn: (requiresApproval: boolean,policyUntil: number) => Promise<T>) {
    const { validUntil,approvalRequired } = await this.check(u,r,stage);
    const value = await fn(approvalRequired,validUntil);
    if (!Number.isSafeInteger(validUntil) || this.store.clock.now().getTime() >= validUntil) fail("not_found");
    return value;
  }
  find(id: string) { return this.work(u => invocation(u,id)); }
  async issuedInvocation(u: ExecutionUnit,receipt: ToolAttemptReceipt,historical: boolean) {
    const record = await invocation(u,receipt.invocationId), latest = record?.attempts.at(-1);
    if (record?.status !== (historical ? "succeeded" : "running") || !latest ||
        !sameToolAttemptReceipt(latest,receipt)) fail("not_found");
    const exact = await new IamState(u.tx,u.scope.organisationId).one("exec_attempts",{
      ...u.scope,"value.invocationId": receipt.invocationId,"value.ordinal": receipt.ordinal
    });
    if (!exact?.issuedAt || !sameToolAttemptReceipt(exact.value,receipt) ||
        (historical ? exact.outcome?.effect !== "completed" : exact.outcome !== null)) fail("not_found");
    return record;
  }
  retainLateEvidence(input: ToolAttemptReceipt, observed: unknown) {
    const receipt = parse(ToolAttemptReceiptDto,input), late = parse(ToolOutcomeEvidenceDto,observed);
    const proof = this.#issued.get(receipt.attemptId);
    if (!proof || fingerprint(receipt.fence) !== fingerprint(this.fence)) return Promise.resolve("unavailable" as const);
    return this.store.runtime.transaction("execution-historical-tool-evidence",async tx => {
      const u = await originalExecution(tx,this.store,this.fence);
      const filter = { ...u.scope,"value.invocationId": receipt.invocationId,"value.ordinal": receipt.ordinal };
      const doc = await u.tx.collection("exec_attempts").findOne(filter);
      if (!doc) return "unavailable" as const;
      const a = decode("exec_attempts",doc);
      if (!a.issuedAt || a.issueDigest !== fingerprint(proof) || !sameToolAttemptReceipt(a.value,receipt)) return "conflict" as const;
      const r = await invocation(u,receipt.invocationId);
      if (!r || r.principalId !== this.store.actor.principalId) return "unavailable" as const;
      const raw = await tx.collection("exec_approvals").findOne({ ...u.scope,"value.binding.invocationId": r.invocationId,"value.status": "consumed" });
      const approval = raw && decode("exec_approvals",raw).value;
      if (approval && (!approval.consumption || !sameToolAttemptReceipt(approval.consumption.receipt,receipt)) ||
          a.issueBinding !== issueBinding(r,receipt,approval?.id ?? null)) return "conflict" as const;
      if (a.late && fingerprint(a.late) === fingerprint(late)) return "unchanged" as const;
      const committed = a.value.evidence;
      if (a.late && a.late.effect !== "unknown" || committed && committed.effect !== "unknown" &&
          (committed.effect !== late.effect || committed.externalRef && late.externalRef && committed.externalRef !== late.externalRef)) return "conflict" as const;
      const changed = await tx.collection("exec_attempts").updateOne({ ...filter,issueDigest: a.issueDigest,late: a.late },{ $set: { late } });
      if (changed.matchedCount !== 1) fail("conflict");
      return "retained" as const;
    });
  }
  invocationBudget() { return this.work(async u => budget(u)); }
  ensureIntent(proposed: ToolInvocationIntent) {
    const validated = parse(ToolInvocationIntentDto,proposed);
    // BSON encodes an explicitly undefined optional field as null. Persist the canonical JSON intent.
    const intent = parse(ToolInvocationIntentDto,JSON.parse(JSON.stringify(validated)));
    return this.work(async u => this.guarded(u,intent,"admission",async () => {
      const snapshot = u.row.value.compositionSnapshot, ref = intent.tool, o = intent.occurrence;
      const expectedId = await sha256(JSON.stringify(["agentcontext-invocation-v1",u.scope.organisationId,u.scope.workspaceId,u.scope.executionId,
        u.scope.simulationGeneration,snapshot.graph.id,snapshot.graph.version,o.namespace,o.nodeId,o.occurrence,o.ordinal]));
      if (intent.invocationId !== expectedId || intent.idempotencyKey !== await toolOperationKey(expectedId,ref,intent.connectorId,intent.resource,intent.argumentsHash)) fail("invalid_input");
      const binding = snapshot.tools.find(b => fingerprint(b.tool) === fingerprint(ref));
      if (!binding || (binding.connectorId ?? null) !== intent.connectorId) fail("not_found");
      const def = await u.tx.collection("exec_definitions").findOne({ organisationId: u.scope.organisationId,workspaceId: u.scope.workspaceId,
        kind: "tool","value.id": ref.id,"value.version": ref.version });
      if (!def) fail("not_found");
      const tool = parse(ToolDefinitionDto,decode("exec_definitions",def).value);
      if (tool.status !== "active" || tool.sideEffect !== intent.effect || tool.maxAttempts !== intent.maxAttempts) fail("conflict");
      const existing = await invocation(u,intent.invocationId);
      if (existing) {
        const original = ToolInvocationIntentDto.parse(Object.fromEntries(Object.keys(ToolInvocationIntentDto.shape).filter(k => k in existing).map(k => [k,Reflect.get(existing,k)])));
        if (fingerprint(original) !== fingerprint(intent)) fail("conflict");
        return { status: "unchanged",record: existing } as const;
      }
      const [head] = await u.tx.collection("exec_checkpoints").page({ ...u.scope,"value.namespace": o.namespace },{ "value.sequence": -1 },1);
      if (!head) fail("conflict");
      const cp = decode("exec_checkpoints",head).value;
      if (cp.id !== intent.checkpointId) fail("conflict");
      const native = parse(NativeGraphEnvelopeDto,cp.state);
      const state = parse(RuntimeGraphStateDto,native.checkpoint.channel_values.data);
      const call = state.outcome?.kind === "tool-calls" && state.outcome.calls[o.ordinal];
      if (state.executionId !== u.scope.executionId || fingerprint(state.graph) !== fingerprint(snapshot.graph) ||
          o.namespace !== "" || o.nodeId !== "tools" || o.occurrence !== "turn-"+state.turn || !call ||
          fingerprint(call.tool) !== fingerprint(ref) || await sha256(canonicalJson(call.arguments)) !== intent.argumentsHash ||
          intent.proposal && (intent.proposal.modelCallId !== call.modelCallId || intent.proposal.proposalId !== call.id)) fail("conflict");
      if (u.row.logicalTools >= budget(u).logicalLimit) return { status: "budget_exhausted" } as const;
      const ts = new Date(u.now).toISOString();
      const value = { ...intent,...u.scope,principalId: u.row.principalId,graph: snapshot.graph,intentFence: this.fence,
        status: "pending" as const,revision: 1,createdAt: ts,updatedAt: ts };
      await u.tx.collection("exec_invocations").insertOne(decode("exec_invocations",{ ...u.scope,schemaVersion: 1,value }));
      u.row.logicalTools = next(u.row.logicalTools);
      await u.trace({ kind: "invocation",tool: ref,invocationId: intent.invocationId,effect: intent.effect,connectorId: intent.connectorId,
        checkpointId: intent.checkpointId,ordinal: o.ordinal,modelCallId: intent.proposal?.modelCallId ?? null,fence: this.fence.fencingToken });
      return { status: "created",record: { ...value,attempts: [] } } as const;
    }));
  }
  claim(id: string, expectedRevision: number) {
    return this.work(async u => {
      const r = await invocation(u,id);
      if (!r || r.revision !== expectedRevision) fail("conflict");
      return this.guarded(u,r,"claim",async () => {
        if (r.status === "succeeded") fail("conflict");
        const decision = toolRecoveryDecision(r,budget(u));
        if (decision !== "pending" && decision !== "retryable") return { status: decision } as const;
        const ordinal = next(r.attempts.length);
        const receipt = { invocationId: id,attemptId: id+":a"+ordinal,ordinal,fence: this.fence };
        const value = { ...receipt,admittedAt: new Date(u.now).toISOString(),completedAt: null,evidence: null };
        await u.tx.collection("exec_attempts").insertOne(decode("exec_attempts",{ ...u.scope,schemaVersion: 1,value,issuedAt: null,outcome: null,reconciliation: null,late: null }));
        const revision = await replace(u,r,"running");
        u.row.attempts = next(u.row.attempts);
        if (ordinal > 1) u.row.retries = next(u.row.retries);
        await u.activity("tool-admitted",ordinal);
        await u.trace({ kind: "attempt",invocationId: id,attemptId: receipt.attemptId,ordinal,fence: this.fence.fencingToken,state: "running",durationMs: null });
        return { status: "admitted",receipt,revision,idempotencyKey: r.idempotencyKey } as const;
      });
    });
  }
  /** Composition inside the action workload. Every lookup uses the persisted invocation and current M6.4 fence. */
  credentialAction(credentials: MongoCredentialLifecycle, toolDefinition: VersionedReference, capability: string,
    args: ModelJsonObject, scoped?: Omit<Extract<ProtectedActionScope,{ provider: "aws" }>,"provider">) {
    return this.actionAuthority(credentials,toolDefinition,capability,args,scoped && { provider: "aws",...scoped });
  }
  githubCredentialAction(credentials: MongoCredentialLifecycle, connectorId: string, repositoryId: number, configurationPin: string) {
    const args = parse(githubRepositoryCheckArguments,{ repositoryId });
    return this.actionAuthority(credentials,githubRepositoryCheckTool,"read",args,
      { provider: "github",connectorId,repositoryId: args.repositoryId,configurationPin });
  }
  githubReadAction(credentials: MongoCredentialLifecycle, connectorId: string, id: GitHubReadId, version: number,
    input: unknown, configurationPin: string) {
    if (version !== githubReadVersion) fail("invalid_input");
    const args = githubReadCatalogue[id].args.safeParse(input);
    if (!args.success) fail("invalid_input");
    return this.actionAuthority(credentials,{ id,version },githubReadCapability,args.data,
      { provider: "github",connectorId,repositoryId: args.data.repositoryId,configurationPin });
  }
  private async validateAwsResult(u: ExecutionUnit,admitted: AdmittedInvocation,
    value: ModelJson,approvalId: string | null) {
    const { record: r,credentialPin } = admitted, op = protectedAwsOperation(u,admitted);
    const sdk = value && typeof value === "object" && "dataset" in value && value.dataset === lambdaSdkDataset;
    if (!sdk && !op) return;
    if (!sdk || !op || !credentialPin || !this.awsCredentials || (u.row.value.trigger && !u.row.value.background) || r.effect !== "read-only") fail("not_found");
    const contract = lambdaToolContracts[op];
    if (!contract.output.safeParse(value).success) fail("invalid_record");
    const selection = await selectExecutionCredential(u,this.store.actor,this.awsCredentials,r,contract.capability,undefined,
      u.row.value.status === "succeeded");
    const pin = awsResultPin(r,await policyEpoch(u.tx,u.scope),approvalId,selection);
    if (credentialPin !== pin || this.store.clock.now().getTime() >= selection.validUntil) fail("not_found");
  }
  async verifyAwsObservation(receipt: ToolAttemptReceipt, authorityPin: string, budget: TransactionBudget) {
    return this.store.withExecution(receipt.fence.executionId,"result",async u => {
      const admitted = await readInvocation(u,receipt.invocationId), r = admitted?.record, latest = r?.attempts.at(-1);
      if (!admitted || !r || !latest || !this.projectionTrust || u.row.sessionId !== this.store.actor.sessionId ||
          u.row.value.cancellationRequestedAt || ["failed","cancelled"].includes(u.row.value.status) ||
          r.status !== "succeeded" || admitted.credentialPin !== authorityPin ||
          protectedAwsOperation(u,admitted) !== "configuration" || !sameToolAttemptReceipt(latest,receipt)) fail("not_found");
      await this.guarded(u,r,"result",async required => {
        const approval = required ? await this.approved(u,r,receipt,true) : null;
        const evidence = await new IamState(u.tx,u.scope.organisationId).one("exec_evidence",{
          ...u.scope,invocationId: r.invocationId,attemptId: receipt.attemptId,ref: "tool:"+receipt.attemptId,argumentHash: r.argumentsHash
        });
        if (!evidence) fail("not_found");
        await verifyStoredAwsProjection(u,r,admitted.credentialPin,approval?.id ?? null,evidence,this.projectionTrust);
        await this.validateAwsResult(u,admitted,evidence.value,approval?.id ?? null);
      });
    },undefined,undefined,budget);
  }
  private actionAuthority(credentials: MongoCredentialLifecycle, toolDefinition: VersionedReference, capability: string,
    args: ModelJsonObject, scoped?: ProtectedActionScope) {
    const tool = structuredClone(toolDefinition), actualArgs = structuredClone(args), scope = scoped && structuredClone(scoped);
    let continuation: { proof: string; revision: number } | undefined;
    let resolvedAuthority: string | undefined;
    return { current: async (identity: Omit<ActionIdentity,"credentialRevision"> & { credentialRevision?: number },
      phase: "inspect" | "resolve" | "issue" | "continue",budget?: TransactionBudget,
      publication?: ModelJson) => {
      if (phase === "inspect" && scope?.provider !== "github") fail("invalid_input");
      if (publication !== undefined && (phase !== "continue" || scope?.provider !== "github" || !protectedGitHubRead(tool))) fail("invalid_input");
      const receipt = parse(ToolAttemptReceiptDto,identity.receipt),actor = this.store.actor,requestedRevision = identity.credentialRevision;
      if (identity.organisationId !== actor.organisationId || identity.workspaceId !== actor.workspaceId ||
        identity.sessionId !== actor.sessionId || identity.principalId !== actor.principalId ||
        fingerprint(receipt.fence) !== fingerprint(this.fence)) fail("not_found");
      const sdk = scope?.provider === "aws" ? scope.sdk : undefined;
      if (requestedRevision === undefined && !sdk) fail("not_found");
      if (sdk) credentials.assertCanIssueAws();
      const argumentsHash = await sha256(canonicalJson(actualArgs));
      const resolutionBinding = (authorityPin: string,revision: number) => fingerprint([receipt,revision,authorityPin]);
      const proof = phase === "issue" ? issueSecret() : null;
      const issued = continuation;
      if (phase === "continue" && (!scope || !issued)) fail("not_found");
      const result = await this.work(async u => {
        const admitted = await readInvocation(u,receipt.invocationId), r = admitted?.record, attempt = r?.attempts.at(-1);
        if (!admitted || !r || !attempt || r.principalId !== actor.principalId || !sameToolAttemptReceipt(attempt,receipt) ||
          r.status !== "running" || !r.connectorId || !r.resource || (r.resource.members && !sdk) ||
          r.tool.id !== tool.id || r.tool.version !== tool.version || r.argumentsHash !== argumentsHash) fail("not_found");
        const connectorId = r.connectorId, resource = r.resource;
        if (scope && (r.effect !== "read-only" || scope.connectorId !== connectorId || (u.row.value.trigger && (!u.row.value.background || scope.provider !== "aws")) ||
          (scope.provider === "github" ? resource.id !== String(scope.repositoryId) || resource.region !== undefined :
            scope.resourceId !== resource.id || scope.region !== resource.region))) fail("not_found");
        if (sdk && (sdk.observedAt !== u.row.value.createdAt ||
          fingerprint(sdk.members ?? null) !== fingerprint(resource.members ?? null))) fail("not_found");
        return this.guarded(u,r,"issue",async (required,policyUntil) => {
          const approval = required || r.effect !== "read-only" ? await this.approved(u,r,receipt,true) : null;
          const selected = await selectExecutionCredential(u,actor,credentials,r,capability,requestedRevision);
          const { aws,github,reference,credential: active,policy,use } = selected;
          if (scope?.provider === "github" ? github?.configurationPin !== scope.configurationPin : !!github) fail("not_found");
          const protectedAuthority = scope?.provider === "github" ? github : scope?.provider === "aws" ? aws : undefined;
          const epoch = await policyEpoch(u.tx,u.scope);
          const authorityPin = sdk ? awsResultPin(r,epoch,approval?.id ?? null,selected) :
            protectedAuthority ? fingerprint([protectedAuthority,reference,active,policy,use,epoch,approval?.id ?? null]) : undefined;
          if (scope && (!authorityPin || ((phase === "issue" || phase === "continue") && resolvedAuthority !== resolutionBinding(authorityPin,r.revision))))
            fail("conflict");
          // Persist only a digest of metadata identity. Every later attempt for this invocation must use the original version.
          const identity = [selected.credentialId,selected.revision,selected.reference.versionId];
          const pin = sdk ? authorityPin! :
            fingerprint(selected.reference.store === "secrets-manager" ? identity : [...identity,selected.reference.store]);
          const invocationKey = { ...u.scope,"value.invocationId": r.invocationId,"value.revision": r.revision };
          if (phase === "continue") {
            const current = await u.tx.collection("exec_attempts").findOne({ ...u.scope,"value.attemptId": receipt.attemptId,
              issuedAt: { $ne: null },outcome: null,issueDigest: fingerprint(issued!.proof),
              issueBinding: issueBinding(r,receipt,approval?.id ?? null) });
            if (!current || issued!.revision !== r.revision ||
              !await u.tx.collection("exec_invocations").findOne({ ...invocationKey,credentialPin: pin })) fail("conflict");
          } else if (proof) {
            if (!await u.tx.collection("exec_invocations").findOne({ ...invocationKey,credentialPin: pin })) fail("conflict");
            if (!await this.recordIssue(u,r,receipt,approval?.id ?? null,proof)) fail("conflict");
          } else {
            const pending = await u.tx.collection("exec_attempts").findOne({ ...u.scope,"value.attemptId": receipt.attemptId,issuedAt: null,outcome: null });
            if (!pending) fail("conflict");
            if (phase === "inspect") {
              if (admitted.credentialPin !== undefined && admitted.credentialPin !== pin) fail("conflict");
            } else {
              const pinned = await u.tx.collection("exec_invocations").updateOne({ ...invocationKey,
                $or: [{ credentialPin: { $exists: false } },{ credentialPin: pin }] },{ $set: { credentialPin: pin } });
              if (!pinned.matchedCount) fail("conflict");
              await auditTool(u,r,receipt,"credential:resolution-authorized",this.store.ids.next("credential-resolution"));
            }
          }
          if (approval && Date.parse(approval.expiresAt) <= this.store.clock.now().getTime()) fail("not_found");
          if (!Number.isSafeInteger(u.dispatchUntil)) fail("not_found");
          const validUntil = Math.min(selected.validUntil,u.dispatchUntil!,policyUntil,approval ? Date.parse(approval.expiresAt) : Infinity);
          if (publication !== undefined) {
            if (!githubReadId(tool.id) || !authorityPin || requestedRevision === undefined || !issued) fail("invalid_input");
            const output = githubReadCatalogue[tool.id].result.safeParse(publication);
            if (!output.success || output.data.repositoryId !== Number(resource.id)) fail("invalid_input");
            await this.#record(u,admitted,receipt,r.revision,{ effect: "completed",resultRef: "tool:"+receipt.attemptId },output.data,
              undefined,{ authorityPin,credentialRevision: requestedRevision,issueProof: issued.proof,approvalId: approval?.id ?? null,validUntil });
          }
          return { ...selected,authorityPin,invocationRevision: r.revision,validUntil,
            ...(sdk && { awsCacheAuthority: awsCacheAuthority(epoch,approval?.id ?? null,selected) }) };
        });
      },budget);
      if (phase === "resolve" && result.authorityPin) {
        const binding = resolutionBinding(result.authorityPin,result.invocationRevision);
        resolvedAuthority ??= binding;
        if (resolvedAuthority !== binding) fail("conflict");
      }
      if (proof) {
        this.#issued.set(receipt.attemptId,proof);
        continuation = { proof,revision: result.invocationRevision };
      }
      return result;
    } };
  }
  private async recordIssue(u: ExecutionUnit,r: ToolInvocationRecord,receipt: ToolAttemptReceipt,approvalId: string | null,proof: string) {
    const update = await u.tx.collection("exec_attempts").updateOne({ ...u.scope,"value.invocationId": r.invocationId,
      "value.ordinal": receipt.ordinal,issuedAt: null,outcome: null },{ $set: { issuedAt: new Date(u.now).toISOString(),
      issueDigest: fingerprint(proof),issueBinding: issueBinding(r,receipt,approvalId) } });
    if (!update.modifiedCount) return false;
    await auditTool(u,r,receipt,"tool:issue-authorized");
    await u.trace({ kind: "gateway",stage: "claimed",invocationId: r.invocationId,attemptId: receipt.attemptId });
    return true;
  }
  async markIssue(input: ToolAttemptReceipt, operationKey: string, args: ModelJsonObject,budget?: TransactionBudget) {
    const receipt = parse(ToolAttemptReceiptDto,input), argumentsHash = sha256(canonicalJson(args)), proof = issueSecret();
    const issued = await this.work(async u => {
      const admitted = await readInvocation(u,receipt.invocationId), r = admitted?.record, a = r?.attempts.at(-1);
      if (!admitted || !r || !a || !sameToolAttemptReceipt(a,receipt) || fingerprint(receipt.fence) !== fingerprint(this.fence) ||
          protectedAwsOperation(u,admitted) || protectedGitHubRead(r.tool) || isIndependentJiraTaskCreation(r.tool) || r.status !== "running" ||
          operationKey !== r.idempotencyKey || await argumentsHash !== r.argumentsHash) fail("conflict");
      return this.guarded(u,r,"issue",async required => {
        const approval = required || r.effect !== "read-only" ? await this.approved(u,r,receipt,true) : null;
        if (!await this.recordIssue(u,r,receipt,approval?.id ?? null,proof)) return false;
        if (approval && Date.parse(approval.expiresAt) <= this.store.clock.now().getTime()) fail("not_found");
        return true;
      });
    },budget);
    if (issued) this.#issued.set(receipt.attemptId,proof);
    return issued;
  }
  private async withUnissuedJiraTask<T>(input: IndependentJiraTaskMutation, budget: TransactionBudget,
    work: (u: ExecutionUnit, admitted: AdmittedInvocation, validUntil: number) => Promise<T>) {
    const { receipt, approvalId, args, target } = input;
    const argumentsHash = await sha256(canonicalJson(args));
    return this.work(async u => {
      const admitted = await readInvocation(u, receipt.invocationId), r = admitted?.record, last = r?.attempts.at(-1);
      if (!admitted || !r || !last || !isIndependentJiraTaskCreation(r.tool) || r.effect !== "non-idempotent" ||
          r.maxAttempts !== 1 || receipt.ordinal !== 1 || r.status !== "running" || !sameToolAttemptReceipt(last, receipt) ||
          fingerprint(receipt.fence) !== fingerprint(this.fence) || r.connectorId !== target.binding.id || r.argumentsHash !== argumentsHash) fail("conflict");
      return this.guarded(u, r, "issue", async (required, until) => {
        const approval = await this.approved(u, r, receipt, true);
        const preview = approval.binding.preview;
        if (!required || approval.id !== approvalId || preview.operation !== "jira-create-issue@2" ||
            preview.authorityHash !== fingerprint(target) || fingerprint(preview.creation) !== fingerprint(target.creation)) fail("not_found");
        u.fenceProtectedTool();
        return work(u, admitted, Math.min(until, Date.parse(approval.expiresAt)));
      });
    }, budget);
  }
  async issueIndependentJiraTask(raw: IndependentJiraTaskMutation, budget: TransactionBudget) {
    const input = parse(IndependentJiraTaskMutationDto, raw), { receipt, approvalId } = input, proof = issueSecret();
    const validUntil = await this.withUnissuedJiraTask(input, budget, async (u, admitted, validUntil) => {
      if (!await this.recordIssue(u, admitted.record, receipt, approvalId, proof)) fail("conflict");
      return validUntil;
    });
    this.#issued.set(receipt.attemptId, proof);
    return validUntil;
  }
  async invalidateUnissuedJiraTask(raw: IndependentJiraTaskMutation, budget: TransactionBudget) {
    const input = parse(IndependentJiraTaskMutationDto, raw);
    await this.withUnissuedJiraTask(input, budget, async (u, admitted) => {
      await this.#record(u, admitted, input.receipt, admitted.record.revision, { effect: "not-executed", code: "rejected" });
    });
  }
  async settleIndependentJiraTask(input: IndependentJiraTaskMutation, raw: IndependentJiraTaskProviderOutcome) {
    const { receipt, approvalId, target, args } = parse(IndependentJiraTaskMutationDto, input);
    const observed = parse(IndependentJiraTaskProviderOutcomeDto, raw);
    const proof = this.#issued.get(receipt.attemptId);
    if (!proof || fingerprint(receipt.fence) !== fingerprint(this.fence)) fail("conflict");
    const ref = "tool:" + receipt.attemptId;
    const issue = observed.status === "confirmed" ? observed.issue : undefined;
    if (issue && (issue.projectId !== target.projectId || issue.issueTypeId !== target.creation.issueTypeId ||
        !issue.issueKey.startsWith(args.projectKey + "-"))) fail("invalid_input");
    const outcome: ToolAttemptOutcome = observed.status === "confirmed" ? { effect: "completed", resultRef: ref } :
      observed.status === "rejected" ? { effect: "completed-failure", code: "rejected" } : { effect: "unknown", code: observed.code };
    // Exact issue-proof custody survives a local cancellation or a superseded execution lease.
    await this.store.runtime.transaction("execution-jira-task-custody", async tx => {
      const u = await originalExecution(tx, this.store, this.fence);
      const admitted = await readInvocation(u, receipt.invocationId), r = admitted?.record;
      const a = await new IamState(tx, u.scope.organisationId).one("exec_attempts", {
        ...u.scope, "value.attemptId": receipt.attemptId
      });
      if (!admitted || !r || !isIndependentJiraTaskCreation(r.tool) || !a?.issuedAt ||
          !sameToolAttemptReceipt(a.value, receipt) || a.issueDigest !== fingerprint(proof) ||
          a.issueBinding !== issueBinding(r, receipt, approvalId)) fail("conflict");
      if ((a.reconciliation ?? a.outcome) && outcome.effect === "unknown") return;
      const { epoch, eventHead, traceHead } = u.row;
      if (await this.#record(u, admitted, receipt, r.revision, outcome, issue, undefined, undefined, true) === "recorded") {
        const updated = await tx.collection("exec_records").replaceOne({ ...u.scope, epoch, eventHead, traceHead }, decode("exec_records", u.row));
        if (updated.matchedCount !== 1) fail("conflict");
      }
    });
  }
  async independentJiraTaskOutcome(u: ExecutionUnit, input: IndependentJiraTaskMutation): Promise<IndependentJiraTaskOutcome> {
    const { receipt, approvalId, target, args } = input;
    const admitted = await readInvocation(u, receipt.invocationId), r = admitted?.record;
    const a = await new IamState(u.tx, u.scope.organisationId).one("exec_attempts", { ...u.scope, "value.attemptId": receipt.attemptId });
    if (!admitted || !r || !isIndependentJiraTaskCreation(r.tool) || !a || !sameToolAttemptReceipt(a.value, receipt) ||
        a.issuedAt && a.issueBinding !== issueBinding(r, receipt, approvalId)) fail("conflict");
    const identity = { executionId: u.scope.executionId, invocationId: receipt.invocationId };
    let result = a.reconciliation ?? a.outcome;
    if (!result) {
      const lease = u.row.lease;
      const expired = !lease || fingerprint(captureFence(lease)) !== fingerprint(receipt.fence) ||
        Date.parse(lease.expiresAt) <= u.now || u.row.deadlineMs === null || u.row.deadlineMs <= u.now ||
        u.row.value.cancellationRequestedAt !== null || u.row.value.completedAt !== null;
      if (!expired) return { ...identity, status: a.issuedAt ? "in-flight" : "not-issued" };
      result = a.issuedAt ? { effect: "unknown", code: "unobserved" } : { effect: "not-executed", code: "not-dispatched" };
      await this.#record(u, admitted, receipt, r.revision, result);
    }
    if (result.effect !== "completed") {
      if (result.effect === "unknown" || (a.issuedAt && result.effect === "not-executed")) {
        return { ...identity, status: "operator-review-required" };
      }
      if (result.effect === "completed-failure") return { ...identity, status: "rejected" };
      return { ...identity, status: result.code === "rejected" ? "fresh-approval-required" : "not-issued" };
    }
    const stored = await new IamState(u.tx, u.scope.organisationId).one("exec_evidence", {
      ...u.scope, invocationId: receipt.invocationId, ref: "tool:" + receipt.attemptId,
      attemptId: receipt.attemptId, argumentHash: r.argumentsHash
    });
    const issue = parse(IndependentJiraTaskIssueDto, stored?.value);
    if (issue.projectId !== target.projectId || issue.issueTypeId !== target.creation.issueTypeId ||
        !issue.issueKey.startsWith(args.projectKey + "-")) fail("conflict");
    return { ...identity, status: "confirmed", issue };
  }
  private async approved(u: ExecutionUnit,r: ToolInvocationRecord,receipt: ToolAttemptReceipt,issuing: boolean) {
    const approval = await consumedApproval(u.tx,u.scope,r,receipt,await policyEpoch(u.tx,u.scope));
    if (issuing && Date.parse(approval.expiresAt) <= this.store.clock.now().getTime()) fail("not_found");
    return approval;
  }
  private async checkGitHubResult(u: ExecutionUnit,r: ToolInvocationRecord,receipt: ToolAttemptReceipt,approvalId: string | null) {
    if (!protectedGitHubRead(r.tool)) return;
    if (!this.githubResult || !r.resource || !r.connectorId || r.resource.region || r.resource.members || u.row.value.trigger) fail("not_found");
    const state = new IamState(u.tx,u.scope.organisationId),actor = this.store.actor;
    const attempt = await state.one("exec_attempts",{ ...u.scope,"value.attemptId": receipt.attemptId });
    const pin = attempt?.githubReadPin;
    if (!pin || !attempt.issuedAt || !sameToolAttemptReceipt(attempt.value,receipt) ||
        attempt.issueBinding !== issueBinding(r,receipt,approvalId)) fail("not_found");
    const repository = githubId.safeParse(Number(r.resource.id));
    if (!repository.success || String(repository.data) !== r.resource.id) fail("not_found");
    const resolved = await this.githubResult.lifecycle.activeGitHub(actor,r.connectorId,repository.data,this.githubResult.configurationPin,u.tx);
    const { github,reference,credential: active,policy,use,validUntil } = resolved;
    if (resolved.revision !== pin.credentialRevision || !(this.store.clock.now().getTime() < validUntil) ||
      pin.authorityPin !== fingerprint([github,reference,active,policy,use,await policyEpoch(u.tx,u.scope),approvalId])) fail("not_found");
    return { active: resolved,attempt,pin };
  }
  async verifyGitHubResult(u: ExecutionUnit,receipt: ToolAttemptReceipt) {
    const admitted = await readInvocation(u,receipt.invocationId), r = admitted?.record;
    const attempt = r?.attempts.find(candidate => candidate.attemptId === receipt.attemptId);
    if (!admitted || !r || !attempt || !this.githubResult || !protectedGitHubRead(r.tool) ||
      !sameToolAttemptReceipt(attempt,receipt) || attempt.evidence?.effect !== "completed") fail("not_found");
    const { publicKey } = this.githubResult.evidenceKeys;
    return this.guarded(u,r,"result",async (required,policyUntil) => {
      const approval = required ? await this.approved(u,r,attempt,false) : null;
      const custody = await this.checkGitHubResult(u,r,attempt,approval?.id ?? null);
      if (!custody) fail("not_found");
      const { active,attempt: original,pin } = custody;
      const ref = "tool:"+receipt.attemptId;
      const doc = await u.tx.collection("exec_evidence").findOne({ ...u.scope,invocationId: r.invocationId,
        ref,attemptId: receipt.attemptId });
      if (!doc || original.outcome?.effect !== "completed" || original.outcome.resultRef !== ref ||
        original.reconciliation || !attempt.completedAt) fail("not_found");
      const evidence = decode("exec_evidence",doc), seal = evidence.githubSeal;
      if (!seal || evidence.argumentHash !== r.argumentsHash || Date.parse(attempt.completedAt) !== seal.publishedAt ||
        seal.publishedAt > u.now ||
        !authenticGitHubEvidence(publicKey,githubEvidenceIdentity(u,r,original,admitted.credentialPin,pin,
          approval?.id ?? null,evidence.value),seal)) fail("not_found");
      return { r,active,evidence,approvalId: approval?.id,validUntil: Math.min(active.validUntil,policyUntil) };
    });
  }
  githubResultForCustody(receipt: ToolAttemptReceipt,budget: TransactionBudget) {
    return this.store.withExecution(receipt.fence.executionId,"result",async u => {
      const { r,active,evidence,approvalId,validUntil } = await this.verifyGitHubResult(u,receipt);
      return { active,validUntil,result: { ...(approvalId && { approvalId }),argumentHash: r.argumentsHash,tool: r.tool,
        connectorId: r.connectorId,resource: r.resource,attemptId: receipt.attemptId,value: evidence.value } };
    },undefined,undefined,budget);
  }
  async publish(receipt: ToolAttemptReceipt, outcome: Extract<ToolAttemptOutcome,{ effect: "completed" }>, evidence: ProtectedToolResult,
    publicationBudget?: TransactionBudget) {
    const data = structuredClone(evidence), accepted = parse(ToolAttemptReceiptDto,receipt), observed = parse(ToolAttemptOutcomeDto,outcome);
    if (observed.effect !== "completed") fail("invalid_input");
    await this.work(async u => {
      const admitted = await readInvocation(u,accepted.invocationId), r = admitted?.record;
      if (!admitted || !r || protectedGitHubRead(r.tool) || isIndependentJiraTaskCreation(r.tool) ||
          fingerprint(accepted.fence) !== fingerprint(this.fence) || data.argumentHash !== r.argumentsHash ||
          fingerprint(data.tool) !== fingerprint(r.tool) || data.connectorId !== r.connectorId || data.attemptId !== accepted.attemptId ||
          fingerprint(data.resource ?? null) !== fingerprint(r.resource ?? null)) fail("conflict");
      const aws = protectedAwsOperation(u,admitted);
      await this.guarded(u,r,"result",async required => {
        const creating = r.status !== "succeeded";
        const approval = required || r.effect !== "read-only" ? await this.approved(u,r,accepted,!!aws && creating) : undefined;
        if (data.approvalId !== approval?.id) fail("conflict");
        if (!aws) await this.validateAwsResult(u,admitted,data.value,approval?.id ?? null);
        await this.#record(u,admitted,accepted,r.revision,observed,data.value,aws ? approval ?? null : undefined);
      });
    },publicationBudget);
  }
  retrieve(invocationId: string,ref: string,budget?: TransactionBudget): Promise<ProtectedToolResult | null> {
    return this.work(async u => {
      const admitted = await readInvocation(u,invocationId), r = admitted?.record, attempt = r?.attempts.at(-1);
      if (!admitted || !r || !attempt || protectedGitHubRead(r.tool) || isIndependentJiraTaskCreation(r.tool) || r.status !== "succeeded" ||
          attempt.evidence?.effect !== "completed" || ref !== "tool:"+attempt.attemptId) return null;
      return this.guarded(u,r,"result",async required => {
        const approvalId = required || r.effect !== "read-only" ? (await this.approved(u,r,attempt,false)).id : undefined;
        const doc = await u.tx.collection("exec_evidence").findOne({ ...u.scope,invocationId,ref,attemptId: attempt.attemptId });
        if (!doc) fail("invalid_record");
        const entry = decode("exec_evidence",doc);
        if (r.argumentsHash !== entry.argumentHash) fail("invalid_record");
        if (protectedAwsOperation(u,admitted))
          await verifyStoredAwsProjection(u,r,admitted.credentialPin,approvalId ?? null,entry,this.projectionTrust);
        await this.validateAwsResult(u,admitted,entry.value,approvalId ?? null);
        return { ...(approvalId && { approvalId }), argumentHash: r.argumentsHash, tool: r.tool, connectorId: r.connectorId,
          resource: r.resource, attemptId: attempt.attemptId, value: entry.value };
      });
    },budget);
  }
  settle(input: ToolAttemptReceipt, expectedRevision: number, observed: ToolAttemptOutcome, evidence?: ModelJson) {
    const receipt = parse(ToolAttemptReceiptDto,input), outcome = parse(ToolAttemptOutcomeDto,observed), data = structuredClone(evidence);
    return this.work(async u => {
      const admitted = await readInvocation(u,receipt.invocationId);
      if (!admitted || fingerprint(receipt.fence) !== fingerprint(this.fence)) fail("conflict");
      const { record: r } = admitted, aws = outcome.effect === "completed" && protectedAwsOperation(u,admitted);
      if (isIndependentJiraTaskCreation(r.tool)) fail("conflict");
      if ((aws || outcome.effect === "completed" && protectedGitHubRead(r.tool)) &&
        (data !== undefined || r.status !== "succeeded")) fail("conflict");
      return this.guarded(u,r,"result",async required => {
        // The graph acknowledges canonical publication without submitting any result data.
        const approval = aws && required ? await this.approved(u,r,receipt,false) : null;
        return this.#record(u,admitted,receipt,expectedRevision,outcome,data,aws ? approval : undefined);
      });
    });
  }
  async #record(u: ExecutionUnit,admitted: AdmittedInvocation,receipt: ToolAttemptReceipt,revision: number,outcome: ToolAttemptOutcome,
    data?: ModelJson,publicationApproval?: Pick<HumanApproval,"id" | "expiresAt"> | null,
    githubPublication?: { authorityPin: string; credentialRevision: number; issueProof: string; approvalId: string | null; validUntil: number },
    jiraCustody = false) {
    const { record: r } = admitted;
    const filter = { ...u.scope,"value.invocationId": receipt.invocationId,"value.ordinal": receipt.ordinal };
    const doc = await u.tx.collection("exec_attempts").findOne(filter);
    if (!doc) fail("not_found");
    const attempt = decode("exec_attempts",doc);
    if (!sameToolAttemptReceipt(attempt.value,receipt)) fail("conflict");
    const completed = outcome.effect === "completed";
    const aws = completed && protectedAwsOperation(u,admitted), approvalId = publicationApproval?.id ?? null;
    const github = completed && protectedGitHubRead(r.tool);
    if (completed && (!attempt.issuedAt || outcome.resultRef !== "tool:"+receipt.attemptId ||
      aws && (publicationApproval === undefined || attempt.issueBinding !== issueBinding(r,receipt,approvalId)))) fail("conflict");
    const prior = jiraCustody ? attempt.reconciliation ?? attempt.outcome : attempt.outcome;
    const reconciling = jiraCustody && prior?.effect === "unknown" && outcome.effect !== "unknown";
    if (prior && !reconciling) {
      if (fingerprint(prior) !== fingerprint(outcome)) fail("conflict");
      if (github && !attempt.githubReadPin) fail("conflict");
      if (completed) {
        const stored = await u.tx.collection("exec_evidence").findOne({ ...u.scope,invocationId: r.invocationId,
          attemptId: receipt.attemptId,argumentHash: r.argumentsHash,ref: outcome.resultRef });
        if (!stored) fail("conflict");
        const entry = decode("exec_evidence",stored);
        if ((github && !entry.githubSeal) || (data !== undefined && fingerprint(entry.value) !== fingerprint(data))) fail("conflict");
        if (aws) {
          await verifyStoredAwsProjection(u,r,admitted.credentialPin,approvalId,entry,this.projectionTrust);
          await this.validateAwsResult(u,admitted,entry.value,approvalId);
        }
      }
      return "unchanged" as const;
    }
    if (github && (!githubPublication || attempt.issueDigest !== fingerprint(githubPublication.issueProof) ||
        attempt.issueBinding !== issueBinding(r,receipt,githubPublication.approvalId))) fail("conflict");
    if (githubPublication && !(this.store.clock.now().getTime() < githubPublication.validUntil)) fail("timeout");
    if (completed && data === undefined || attempt.issuedAt && outcome.effect === "not-executed") fail("conflict");
    if (revision !== r.revision || r.status !== (reconciling ? "outcome-unknown" : "running") ||
        r.attempts.at(-1)?.ordinal !== receipt.ordinal) fail("conflict");
    let expiresAt = Infinity, seal: AwsProjectionSeal | undefined;
    if (aws) {
      const proof = this.#issued.get(receipt.attemptId), projection = this.#protectedResults.get(receipt.attemptId);
      if (data === undefined || !proof || attempt.issueDigest !== fingerprint(proof) ||
        !projection || projection.digest !== fingerprint(data)) fail("conflict");
      seal = projection.seal;
      if (this.projectionTrust && (!seal || seal.revision !== r.revision || seal.issuedAt > u.now ||
          !authenticAwsProjection(this.projectionTrust,projectionIdentity(u,r,attempt,admitted.credentialPin,approvalId,data),seal)))
        fail("conflict");
      expiresAt = Math.min(projection.expiresAt,seal?.expiresAt ?? Infinity,
        publicationApproval ? Date.parse(publicationApproval.expiresAt) : Infinity);
      if (!(this.store.clock.now().getTime() < expiresAt)) fail("timeout");
      await this.authorizeRemotePublication?.();
      await this.validateAwsResult(u,admitted,data,approvalId);
    }
    const pin = githubPublication && { authorityPin: githubPublication.authorityPin,credentialRevision: githubPublication.credentialRevision };
    let githubSeal: ProjectionEvidence["githubSeal"];
    if (githubPublication && pin) {
      if (!this.githubResult || !github) fail("conflict");
      githubSeal = sealGitHubEvidence(this.githubResult.evidenceKeys.privateKey,
        githubEvidenceIdentity(u,r,attempt,admitted.credentialPin,pin,githubPublication.approvalId,data),
        u.now,githubPublication.validUntil);
    }
    if (completed) await u.tx.collection("exec_evidence").insertOne(decode("exec_evidence",{ ...u.scope,schemaVersion: 1,invocationId: r.invocationId,
      attemptId: receipt.attemptId,ref: outcome.resultRef,argumentHash: r.argumentsHash,value: data,
      ...(seal && { awsProjection: seal }),...(githubSeal && { githubSeal }) }));
    const operational = completed ? { effect: outcome.effect,...(outcome.externalRef && { externalRef: outcome.externalRef }) } : outcome;
    await u.tx.collection("exec_attempts").replaceOne({ ...filter,outcome: attempt.outcome },decode("exec_attempts",{ ...attempt,
      ...(reconciling ? { reconciliation: outcome } : { outcome }),
      ...(pin && { githubReadPin: pin }),
      value: { ...attempt.value,completedAt: outcome.effect === "unknown" ? null : new Date(u.now).toISOString(),evidence: operational } }));
    if (completed) {
      await auditTool(u,r,receipt,"tool:result");
      await u.trace({ kind: "gateway",stage: "published",invocationId: r.invocationId,attemptId: receipt.attemptId });
    }
    await replace(u,r,completed ? "succeeded" : outcome.effect === "unknown" ? "outcome-unknown" : "failed");
    await u.activity(completed ? "tool-succeeded" : outcome.effect === "unknown" ? "tool-outcome-unknown" : "tool-failed",receipt.ordinal);
    if (aws && !(this.store.clock.now().getTime() < expiresAt)) fail("timeout");
    if (githubPublication && !(this.store.clock.now().getTime() < githubPublication.validUntil)) fail("timeout");
    return "recorded" as const;
  }
  recover(id: string) {
    return this.work(async u => {
      const admitted = await readInvocation(u,id);
      if (!admitted) fail("not_found");
      let r = admitted.record;
      const last = r.attempts.at(-1);
      if (r.status === "running" && last && last.fence.fencingToken < this.fence.fencingToken) {
        const attempt = await u.tx.collection("exec_attempts").findOne({ ...u.scope,"value.invocationId": id,"value.ordinal": last.ordinal });
        if (!attempt) fail("invalid_record");
        const { issuedAt } = decode("exec_attempts",attempt);
        await this.#record(u,admitted,last,r.revision,issuedAt ? { effect: "unknown",code: "unobserved" } : { effect: "not-executed",code: "not-dispatched" });
        r = (await invocation(u,id))!;
      }
      if (r.status === "succeeded" && last) {
        if (protectedGitHubRead(r.tool) || isIndependentJiraTaskCreation(r.tool)) {
          // The graph retrieves protected content through the authenticated workload.
          return this.guarded(u,r,"result",async () => ({ status: "replay" as const,record: r,resultRef: "tool:"+last.attemptId }));
        }
        const doc = await u.tx.collection("exec_evidence").findOne({ ...u.scope,invocationId: id,attemptId: last.attemptId });
        if (!doc) fail("invalid_record");
        const protectedResult = decode("exec_evidence",doc);
        return this.guarded(u,r,"result",async required => {
          const aws = protectedAwsOperation(u,admitted);
          const approval = aws && required ? await this.approved(u,r,last,false) : undefined;
          if (protectedResult.argumentHash !== r.argumentsHash || protectedResult.ref !== "tool:"+last.attemptId) fail("invalid_record");
          if (aws) await verifyStoredAwsProjection(u,r,admitted.credentialPin,approval?.id ?? null,protectedResult,this.projectionTrust);
          await this.validateAwsResult(u,admitted,protectedResult.value,approval?.id ?? null);
          return { status: "replay" as const,record: r,resultRef: protectedResult.ref,value: protectedResult.value };
        });
      }
      return { status: "decision",record: r,decision: toolRecoveryDecision(r,budget(u)) } as const;
    });
  }
  private async consumed(u: ExecutionUnit,id: string): Promise<ConsumedWriteOperation> {
    const r = await invocation(u,id);
    const a = await u.tx.collection("exec_approvals").findOne({ ...u.scope,"value.binding.invocationId": id,"value.status": "consumed" });
    const approval = a && decode("exec_approvals",a).value, receipt = approval?.consumption?.receipt;
    if (!r || !receipt || !approval || !r.connectorId || !r.resource || !isJiraCreate(r.tool) || r.status !== "outcome-unknown" ||
        !r.attempts.at(-1) || !sameToolAttemptReceipt(r.attempts.at(-1)!,receipt) || r.argumentsHash !== approval.binding.argumentHash) fail("conflict");
    return { receipt,binding: { provider: "synthetic-jira",organisationId: u.scope.organisationId,workspaceId: u.scope.workspaceId,
      generation: u.scope.simulationGeneration,executionId: u.scope.executionId,connectorId: r.connectorId,projectId: r.resource.id,invocationId: id,
      operationKey: r.idempotencyKey,argumentHash: r.argumentsHash,tool: r.tool,approvalId: approval.id,attemptId: receipt.attemptId } };
  }
  async reconcile(id: string,revision: number,provider: Pick<ProviderWriteAdapter,"reconcile" | "confirmsAbsence" | "confirms">) {
    const original = await this.work(u => this.consumed(u,id));
    // Provider observation is outside the retried transaction. Only the exact bound operation can be promoted.
    const observed = provider.reconcile(structuredClone(original.binding));
    if (observed.status === "unknown") return false;
    const confirmed = observed.status === "confirmed" ? JiraEffectDto.safeParse(observed.effect) : null;
    if (confirmed && (!confirmed.success || !sameWriteOperation(original.binding,confirmed.data.binding) || !provider.confirms(original.binding,confirmed.data))) return false;
    if (observed.status === "absent" && (!sameWriteOperation(original.binding,observed.binding) || !provider.confirmsAbsence(original.binding))) return false;
    return this.work(async u => {
      const current = await this.consumed(u,id);
      if (!sameWriteOperation(original.binding,current.binding) || !sameToolAttemptReceipt(original.receipt,current.receipt)) fail("conflict");
      const r = (await invocation(u,id))!;
      if (r.revision !== revision) return false;
      return this.guarded(u,r,"result",async () => {
        const filter = { ...u.scope,"value.invocationId": id,"value.ordinal": current.receipt.ordinal };
        const doc = decode("exec_attempts",await u.tx.collection("exec_attempts").findOne(filter));
        if (!doc.issuedAt || doc.outcome?.effect !== "unknown") return false;
        const at = new Date(u.now).toISOString(),externalRef = confirmed?.success ? confirmed.data.issue.issueId : r.idempotencyKey;
        const ref = "tool:"+current.receipt.attemptId;
        const outcome: ToolAttemptOutcome = confirmed?.success ? { effect: "completed",resultRef: ref,externalRef } :
          { effect: "not-executed",code: "not-dispatched",externalRef };
        if (doc.late && doc.late.effect !== "unknown" &&
            (doc.late.effect !== outcome.effect || doc.late.externalRef && doc.late.externalRef !== externalRef)) return false;
        if (confirmed?.success) await u.tx.collection("exec_evidence").insertOne(decode("exec_evidence",{ ...u.scope,schemaVersion: 1,invocationId: id,
          attemptId: current.receipt.attemptId,ref,argumentHash: r.argumentsHash,value: { issue: confirmed.data.issue,reconciled: true } }));
        const evidence = outcome.effect === "completed" ? { effect: outcome.effect,externalRef } : outcome;
        await u.tx.collection("exec_attempts").replaceOne(filter,decode("exec_attempts",{ ...doc,reconciliation: outcome,value: { ...doc.value,evidence,completedAt: at } }));
        await auditTool(u,r,current.receipt,"tool:reconcile");
        await replace(u,r,confirmed?.success ? "succeeded" : "failed");
        await u.activity(confirmed?.success ? "write-reconciliation-confirmed" : "write-reconciliation-absent");
        return true;
      });
    });
  }
}
