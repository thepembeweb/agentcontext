import { MongoTriggers, IamState, PersistenceError, fingerprint, taskConsentContinuity, type Attribution, type MongoCredentialLifecycle, type TransactionContext } from "@agentcontext/adapters-mongodb";
import { ConfirmTaskBackgroundDto, ReviewTaskBackgroundDto, TaskBackgroundReviewReceiptDto, TaskBackgroundConsentReceiptDto, TaskCommandDto } from "@agentcontext/contracts";
import { TaskExecutionInputDto } from "@agentcontext/contracts/execution";
import { isProtectedAwsInvestigation, lambdaToolContracts, lambdaToolOperation } from "@agentcontext/contracts/lambda-tools";
import { taskExecutionInput } from "@agentcontext/application/execution";
import { defaultConnectorRestrictions, taskOccurrenceRunId, taskTriggerId, taskVersionId,
  type AuditEvent, type RequestedExecutionLimits, type TaskBackgroundConsent, type TriggerState } from "@agentcontext/domain";
import { effectiveExecutionLimits, type ExecutionRecord } from "@agentcontext/domain/execution";
import type { Clock } from "@agentcontext/ports";
import { fenceBackgroundTaskPermission, fenceCurrentPermission, type ScopedRequirement } from "./current-iam";
import type { DurableAwsControls } from "./durable-aws";
import type { z } from "zod";

const consentWindowMs = 30 * 86_400_000;
const deny = (): never => { throw new PersistenceError("not_found"); };

/** Only server composition can supply this protected workload channel. It receives metadata and returns a digest and deadline. */
export interface BackgroundConnectorControls {
  readonly aws: DurableAwsControls;
  check(tx: TransactionContext, owner: Attribution, task: TriggerState, now: number, requestedExpiry?: number): Promise<{ digest: string; validUntil: number }>;
}
export function protectedBackgroundCredentials(aws: DurableAwsControls,
  lifecycle: Pick<MongoCredentialLifecycle,"inspectTaskCredential">): BackgroundConnectorControls {
  return { aws, check: (tx,actor,row,_now,expiry) => lifecycle.inspectTaskCredential(tx,actor,row.definition.id,expiry) };
}

export type BackgroundAuthorization = { clock: Clock; ceilings: RequestedExecutionLimits; background?: BackgroundConnectorControls };

function taskPrincipalId(reviewedDigest: string, revision: number) {
  return "task-principal-" + fingerprint([reviewedDigest,revision]);
}

export function backgroundActor(row: TriggerState, consent: TaskBackgroundConsent): Attribution {
  const { organisationId, workspaceId, ownerId } = row.definition;
  return { organisationId, workspaceId, principalId: ownerId, sessionId: consent.principalId };
}

export function taskWebhookEndpoint(row: TriggerState, consent: TaskBackgroundConsent) {
  const { organisationId, workspaceId, id, generation } = row.definition;
  return fingerprint(["background-task-webhook", organisationId, workspaceId, id, generation, consent.principalId, consent.taskVersionId]);
}

function taskConfiguration(row: TriggerState) {
  return row.task?.versions[row.definition.version - 1]?.configuration ?? deny();
}

export function backgroundLimits(row: TriggerState, ceilings: RequestedExecutionLimits) {
  return effectiveExecutionLimits(taskConfiguration(row).requestedBudgets,
    effectiveExecutionLimits(row.versions[row.definition.version - 1]!.composition.executionLimits, ceilings));
}

export function backgroundInput(row: TriggerState) {
  const configuration = taskConfiguration(row);
  return TaskExecutionInputDto.parse(taskExecutionInput(configuration.trigger, configuration.instructions)).investigation;
}

export function taskBackgroundDigest(row: TriggerState, expiresAt: string, webhookPublicKey: string | undefined,
  authorizationRevision: number, connectorAuthority: string, ceilings: RequestedExecutionLimits) {
  const d = row.definition, v = row.versions[d.version - 1]!;
  return fingerprint(["background-task-consent", d.organisationId, d.workspaceId, d.ownerId, d.generation,
    row.task!.id, taskVersionId(row.task!.id, d.version), v, taskConfiguration(row), backgroundLimits(row, ceilings),
    expiresAt, webhookPublicKey ?? null, authorizationRevision, connectorAuthority]);
}

async function connectorConsent(tx: TransactionContext, row: TriggerState, owner: Attribution, deps: BackgroundAuthorization, requestedExpiry?: number) {
  const v = row.versions[row.definition.version - 1]!;
  const snapshot = v.composition;
  const org = await new IamState(tx, owner.organisationId).organisation();
  if (!deps.background || !org || !(org.connectorPolicy.restrictions ?? defaultConnectorRestrictions).allowBackground ||
      !isProtectedAwsInvestigation(snapshot) || !snapshot.tools.every(b => {
        const op = lambdaToolOperation(b.tool);
        return op && v.bindings.some(binding => b.connectorId === binding.connectorId && binding.capability === lambdaToolContracts[op].capability);
      })) return deny();
  const proof = await deps.background.check(tx, owner, row, deps.clock.now().getTime(), requestedExpiry);
  if (!/^[a-f0-9]{64}$/u.test(proof.digest) || !Number.isSafeInteger(proof.validUntil) || proof.validUntil <= deps.clock.now().getTime()) return deny();
  return proof;
}

export function taskRequirements(row: TriggerState, ordinal = row.definition.version) {
  const snapshot = row.versions[ordinal - 1]!.composition, workspaceId = row.definition.workspaceId;
  const scope = { resource: { type: "agent" as const, id: snapshot.agentProfileId, workspaceId } };
  const requirements: ScopedRequirement[] = [{ action: "agent:read", scope }];
  for (const { id } of snapshot.skills) requirements.push({ action: "skill:read", scope: { resource: { type: "skill", id, workspaceId } } });
  for (const { tool } of snapshot.tools) {
    const scope = { resource: { type: "tool" as const, id: tool.id, workspaceId } };
    requirements.push({ action: "tool:read", scope }, { action: "tool:execute", scope });
  }
  for (const { connectorId: id } of snapshot.connectorBindings)
    requirements.push({ action: "connector:read", scope: { resource: { type: "connector", id, workspaceId } } });
  return { scope, requirements };
}

export function selectOwned(row: TriggerState | null, actor: Attribution, taskId: string, cmd: z.output<typeof TaskCommandDto>) {
  if (!row?.task || row.task.id !== taskId || row.definition.ownerId !== actor.principalId) return deny();
  const d = row.definition;
  if (d.generation !== cmd.generation || d.revision !== cmd.expectedRevision ||
      taskVersionId(taskId, d.version) !== cmd.expectedVersionId) throw new PersistenceError("conflict");
  return row;
}

async function review(tx: TransactionContext, actor: Attribution, taskId: string, cmd: z.output<typeof ReviewTaskBackgroundDto>,
  deps: BackgroundAuthorization) {
  const row = selectOwned(await MongoTriggers.read(tx, actor, taskTriggerId(taskId)), actor, taskId, cmd);
  const d = row.definition, version = row.versions[d.version - 1]!;
  const expiresAt = Date.parse(cmd.expiresAt), now = deps.clock.now().getTime();
  if (expiresAt <= now || expiresAt - now > consentWindowMs ||
      (version.input.schedule.kind === "webhook") !== !!cmd.webhookPublicKey ||
      d.status === "completed" || d.status === "cancelled") return deny();
  const { scope, requirements } = taskRequirements(row);
  const { pin } = await fenceCurrentPermission(tx, actor, "agent:execute", async () => ({ scope, value: null }), deps.clock, requirements);
  const policy = taskConfiguration(row).notificationPolicy;
  if (policy.kind !== "none" && policy.destination.kind === "conversation") {
    const key = { organisationId: d.organisationId,workspaceId: d.workspaceId,ownerId: d.ownerId,generation: d.generation,
      id: policy.destination.conversationId,deleted: false };
    const conversation = await tx.collection("task_conversations").findOne(key);
    if (!conversation || conversation.value.origin &&
        (conversation.value.origin.generation !== d.generation || conversation.value.origin.agentProfileId !== version.input.agentProfileId) ||
        !(await tx.collection("task_conversations").updateOne({ ...key, $or: [
          { publicationFence: { $exists: false } },{ publicationFence: { $lt: Number.MAX_SAFE_INTEGER } }
        ] },{ $inc: { publicationFence: 1 } })).modifiedCount) return deny();
  }
  const connector = await connectorConsent(tx, row, actor, deps, expiresAt);
  if (deps.clock.now().getTime() >= Math.min(pin.validUntil, connector.validUntil, expiresAt)) return deny();
  const reviewedDigest = taskBackgroundDigest(row, cmd.expiresAt, cmd.webhookPublicKey, pin.revision, connector.digest, deps.ceilings);
  return { row, pin, connector, receipt: TaskBackgroundReviewReceiptDto.parse({ ...cmd,
    configuration: taskConfiguration(row), composition: version.composition, effectiveBudgets: backgroundLimits(row, deps.ceilings),
    scope: version.bindings, reviewedDigest }) };
}

export async function reviewTaskBackground(tx: TransactionContext, actor: Attribution, taskId: string, raw: unknown, deps: BackgroundAuthorization) {
  return (await review(tx, actor, taskId, ReviewTaskBackgroundDto.parse(raw), deps)).receipt;
}

export async function grantTaskBackground(tx: TransactionContext, actor: Attribution, taskId: string, raw: unknown, deps: BackgroundAuthorization) {
  const { confirmed: _confirmed, reviewedDigest, ...cmd } = ConfirmTaskBackgroundDto.parse(raw);
  const { row, pin, connector, receipt } = await review(tx, actor, taskId, cmd, deps);
  if (receipt.reviewedDigest !== reviewedDigest) throw new PersistenceError("conflict");
  const revision = (row.task!.backgroundConsent?.revision ?? 0) + 1;
  const principalId = taskPrincipalId(reviewedDigest,revision);
  row.task!.backgroundConsent = { principalId, taskVersionId: cmd.expectedVersionId, revision,
    authorizationRevision: pin.revision, reviewedDigest, connectorAuthority: connector.digest, issuedAt: deps.clock.now().toISOString(),
    expiresAt: cmd.expiresAt, revokedAt: null, ...(cmd.webhookPublicKey && { webhookPublicKey: cmd.webhookPublicKey }) };
  await commitConsent(tx, row, actor, deps.clock, "task:background-consent", () =>
    deps.clock.now().getTime() < Math.min(pin.validUntil, connector.validUntil, Date.parse(cmd.expiresAt)));
  return TaskBackgroundConsentReceiptDto.parse({ principalId, revision, expiresAt: cmd.expiresAt,
    ...(cmd.webhookPublicKey && { webhookEndpointId: taskWebhookEndpoint(row,row.task!.backgroundConsent) }) });
}

export async function revokeTaskBackground(tx: TransactionContext, actor: Attribution, taskId: string, raw: unknown, deps: BackgroundAuthorization) {
  const cmd = TaskCommandDto.parse(raw);
  const row = selectOwned(await MongoTriggers.read(tx, actor, taskTriggerId(taskId)), actor, taskId, cmd);
  const consent = row.task!.backgroundConsent;
  if (!consent || consent.revokedAt) return;
  const { scope } = taskRequirements(row);
  const { pin } = await fenceCurrentPermission(tx, actor, "agent:read", async () => ({ scope, value: null }), deps.clock);
  consent.revokedAt = deps.clock.now().toISOString();
  await commitConsent(tx, row, actor, deps.clock, "task:background-revoke", () => deps.clock.now().getTime() < pin.validUntil);
}

async function commitConsent(tx: TransactionContext, row: TriggerState, actor: Attribution, clock: Clock, action: string, current: () => boolean) {
  const d = row.definition, expected = d.revision++, resourceId = row.task!.id;
  d.updatedAt = clock.now().toISOString();
  const base = { organisationId: d.organisationId, workspaceId: d.workspaceId, resourceId, actorId: actor.principalId };
  const auditId = "task-authority-" + fingerprint([base, d.generation, d.revision, action]);
  const event: AuditEvent = { ...base, id: auditId, requestId: auditId, resourceType: "task", action,
    timestamp: d.updatedAt, outcome: "success", metadata: { taskRevision: d.revision, revision: row.task!.backgroundConsent!.authorizationRevision,
      revisionId: row.task!.backgroundConsent!.taskVersionId } };
  const repo = await MongoTriggers.open(tx, { organisationId: d.organisationId, workspaceId: d.workspaceId, ownerId: d.ownerId, generation: d.generation });
  if (!await repo.commit(row, expected, event, current)) throw new PersistenceError("conflict");
}

export function activeBackgroundConsent(row: TriggerState, now: number) {
  const d = row.definition, task = row.task, consent = task?.backgroundConsent;
  if (!consent || consent.revokedAt || Date.parse(consent.issuedAt) > now || Date.parse(consent.expiresAt) <= now ||
      consent.principalId !== taskPrincipalId(consent.reviewedDigest,consent.revision) ||
      consent.taskVersionId !== taskVersionId(task!.id, d.version)) return deny();
  return consent;
}

/** Revalidate a paused task with the requesting owner's live session before its active state can commit. */
export async function checkOwnerTaskConsent(tx: TransactionContext,row: TriggerState,owner: Attribution,deps: BackgroundAuthorization) {
  const consent = activeBackgroundConsent(row,deps.clock.now().getTime());
  const { scope,requirements } = taskRequirements(row);
  const expiry = Date.parse(consent.expiresAt);
  const { pin } = await fenceCurrentPermission(tx,owner,"agent:execute",async () => ({ scope,value: null }),deps.clock,requirements);
  const connector = await connectorConsent(tx,row,owner,deps,expiry);
  if (connector.digest !== consent.connectorAuthority ||
    consent.reviewedDigest !== taskBackgroundDigest(row,consent.expiresAt,consent.webhookPublicKey,
      consent.authorizationRevision,connector.digest,deps.ceilings) ||
    !await taskConsentContinuity(tx,owner,row.versions[row.definition.version - 1]!.composition,pin.role,consent.authorizationRevision,pin.revision)) return deny();
  return Math.min(pin.validUntil,connector.validUntil,expiry);
}

export async function checkTaskAdmission(tx: TransactionContext, row: TriggerState, consent: TaskBackgroundConsent, deps: BackgroundAuthorization) {
  const actor = backgroundActor(row, consent), connector = await connectorConsent(tx, row, actor, deps);
  const { scope, requirements } = taskRequirements(row);
  const until = Math.min(connector.validUntil, Date.parse(consent.expiresAt));
  const { pin } = await fenceBackgroundTaskPermission(tx, actor, "agent:execute", scope, deps.clock, requirements, null, until);
  if (connector.digest !== consent.connectorAuthority ||
      !await taskConsentContinuity(tx,actor,row.versions[row.definition.version - 1]!.composition,pin.role,consent.authorizationRevision,pin.revision) ||
      consent.reviewedDigest !== taskBackgroundDigest(row, consent.expiresAt, consent.webhookPublicKey,
        consent.authorizationRevision, connector.digest, deps.ceilings)) return deny();
  return pin.validUntil;
}

export async function checkBackgroundExecution(tx: TransactionContext, actor: Attribution, e: ExecutionRecord,
  deps: BackgroundAuthorization, disclosure: boolean) {
  const background = e.background, origin = e.trigger;
  if (!background || !origin || !deps.background) return deny();
  const row = await MongoTriggers.read(tx, e, origin.triggerId, true);
  if (!row?.task || row.task.id !== background.taskId || row.definition.ownerId !== actor.principalId ||
      e.principalId !== actor.principalId || row.definition.generation !== e.simulationGeneration || row.task.cancelling.includes(e.id) ||
      row.definition.version !== origin.version || (row.definition.status !== "active" && !(disclosure && row.definition.status === "completed"))) return deny();
  const consent = activeBackgroundConsent(row, deps.clock.now().getTime());
  const occurrence = row.occurrences.find(o => o.id === origin.occurrenceId);
  if (consent.principalId !== background.principalId || consent.revision !== background.consentRevision ||
      consent.taskVersionId !== background.taskVersionId || occurrence?.status !== "dispatched" || occurrence.executionId !== e.id ||
      occurrence.version !== origin.version || background.taskRunId !== taskOccurrenceRunId(occurrence.id) ||
      !row.task.runs.some(r => r.id === background.taskRunId && r.occurrenceId === occurrence.id && r.taskVersionId === background.taskVersionId)) return deny();
  const connector = await connectorConsent(tx, row, backgroundActor(row, consent), deps);
  if (connector.digest !== consent.connectorAuthority ||
      consent.reviewedDigest !== taskBackgroundDigest(row, consent.expiresAt, consent.webhookPublicKey,
        consent.authorizationRevision, connector.digest, deps.ceilings)) return deny();
  return { row, consent, connector, validUntil: Math.min(connector.validUntil, Date.parse(consent.expiresAt)) };
}
