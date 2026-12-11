import { IamState, MongoCredentialLifecycle, PersistenceError, fingerprint, resumeConfluenceSource, sealConfluenceSource } from "@agentcontext/adapters-mongodb";
import type { Attribution, MongoInfrastructure, TransactionContext } from "@agentcontext/adapters-mongodb";
import { MongoAtlassianRefresh } from "@agentcontext/adapters-mongodb/atlassian-onboarding";
import type { AtlassianRefreshAttempt, MongoAtlassianSetup } from "@agentcontext/adapters-mongodb/atlassian-onboarding";
import {
  atlassianOperationalBinding, atlassianSetupCommand, atlassianSetupKey, atlassianVerificationAction,
  type AtlassianOperationalBinding,
  atlassianVerificationActionResult, type AtlassianVerificationAction
} from "@agentcontext/contracts/atlassian-onboarding";
import { atlassianProject, type AtlassianSelection, type AtlassianVerificationResult } from "@agentcontext/contracts/atlassian-verification";
import { atlassianJiraRead, atlassianJiraReadResult, type AtlassianJiraRead } from "@agentcontext/contracts/jira-reads";
import { atlassianRefreshMaterial, interruptible, matchesResubmissionProof, resubmissionProof, SecretFailure, versionReference,
  type SecretReference, type StorageCommand } from "@agentcontext/credential-management";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import type { z } from "zod";
import type { composeStorage } from "../provider";
import { refreshAtlassianGrant, type AtlassianOAuthApplication } from "./oauth";
import { independentJiraTaskAuthority, type JiraTaskCredentialCheck } from "./jira-task-authority";
import {
  IndependentJiraTaskCreationPreparationDto, IndependentJiraTaskEligibilityDto, IndependentJiraTaskEligibilityResultDto, IndependentJiraTaskPreparationDto,
  IndependentJiraTaskMutationDto, IndependentJiraTaskProposalDto, IndependentJiraTaskReviewDto,
  type IndependentJiraTaskTarget, type JiraTaskCreationOperation
} from "@agentcontext/contracts/jira-write";
import { confluenceTreeOAuthProfile, jiraTaskCreationOAuthProfile, type AtlassianOAuthProfile } from "@agentcontext/contracts/atlassian-onboarding";
import { AtlassianFailure, AtlassianTransport, type AtlassianSender, type VerificationAuthority } from "./transport";
import { observeJiraRead } from "./jira-reads";
import { atlassianConfluenceRead, atlassianConfluenceReadResult } from "@agentcontext/contracts/confluence-reads";
import { atlassianSpace } from "@agentcontext/contracts/atlassian-verification";
import { confluenceReadObservation, selectConfluenceRead, type ConfluenceCapture } from "./confluence-reads";
import { confluenceExecutionRead } from "./confluence-execution";
import { admitConfluenceSource, confluenceSourceSigning, projectConfluenceSource, sourceQuery } from "./confluence-source";
import { confluenceSourceBatch, confluenceSourceRequest, type ConfluenceSourceProjection } from "@agentcontext/contracts/confluence-source";
import { confluenceReadLimits } from "@agentcontext/contracts/confluence-reads";
import { sha256, sourceProviderResource, inspectJson, guardrailLimits } from "@agentcontext/domain";
import { buildJiraTaskOperation, verifyJiraTaskMetadata } from "./jira-task";
import { jiraExecutionRead, type JiraExecutionAuthority } from "./jira-execution";
import { AtlassianVerification, atlassianEnrollmentFingerprint, type AtlassianVerificationEnrollment } from "./verification";

import { AtlassianTokenCache, type AtlassianAccess } from "./token-cache";

type Current = Awaited<ReturnType<MongoAtlassianSetup["operational"]>>;
type Target = AtlassianVerificationAction["target"];
type Ports = Awaited<ReturnType<typeof composeStorage>>;

function input<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new AtlassianFailure("invalid-configuration");
  return parsed.data;
}

function deny(): never { throw new AtlassianFailure("authority-denied"); }

// Preserve this one readiness classification through the persistence transaction boundary.
class MissingJiraTaskAccess extends PersistenceError {
  constructor() { super("not_found"); }
}

function selectionFor(selected: AtlassianSelection, target: Target): AtlassianSelection {
  if (selected.product === "jira") {
    if (target.kind !== "jira-project" || !selected.projectIds.includes(target.projectId)) deny();
    return { product: "jira", projectIds: [target.projectId] };
  }
  const scope = selected.selection;
  if (scope.kind === "spaces") {
    if (target.kind !== "confluence-space" || !scope.spaceIds.includes(target.spaceId)) deny();
    return { product: "confluence", selection: { kind: "spaces", spaceIds: [target.spaceId] } };
  }
  if ((scope.kind === "page" ? target.kind !== "confluence-page" : target.kind !== "confluence-tree-root") ||
    !("pageId" in target) || scope.pageId !== target.pageId || scope.spaceId !== target.spaceId) deny();
  return selected;
}

function permitsObservation(operation: Parameters<VerificationAuthority["assertCurrent"]>[0], target: Target,
  binding: Current["pin"]) {
  if (operation === "disclosure" || operation.operation === "sites") return true;
  if (operation.cloudId !== binding.cloudId || !operation.operation.startsWith(binding.product + "-")) return false;
  switch (operation.operation) {
    case "jira-identity": case "jira-projects": case "confluence-identity": case "confluence-spaces": return true;
    case "jira-permission": return target.kind === "jira-project" && operation.id === target.projectId;
    case "confluence-space": return "spaceId" in target && operation.id === target.spaceId;
    case "confluence-page": return "pageId" in target && operation.id === target.pageId;
    default: return false;
  }
}

interface Configuration {
  runtime: MongoInfrastructure;
  repo: MongoAtlassianSetup;
  lifecycle: MongoCredentialLifecycle;
  refresh: MongoAtlassianRefresh;
  storage: Ports;
  application: AtlassianOAuthApplication;
  currentConfig(): void;
  readClientSecret(id: string): Promise<string>;
  signal: AbortSignal;
  send: AtlassianSender;
  receiptKey: Uint8Array;
  clock: Clock;
  ids: IdGenerator;
  track(work: Promise<unknown>): void;
  reserve?(): void;
  jiraExecutionAuthority?: JiraExecutionAuthority;
  confluenceExecutionAuthority?: JiraExecutionAuthority;
  jiraTaskFixture?: AtlassianSender;
}

export async function composeAtlassianOperations(settings: Configuration) {
  const { runtime, repo, lifecycle, refresh, storage, application, receiptKey, clock, ids } = settings;
  const register = () => runtime.transaction("atlassian-register-application", tx => refresh.registerConfiguration(tx));
  await register().catch((error: unknown) => {
    if (error instanceof PersistenceError && error.code === "duplicate") return register();
    throw error;
  });
  const verifier = new AtlassianVerification(settings.send, clock, application.applicationId);
  const sourceSigning = confluenceSourceSigning(receiptKey,fingerprint(application));
  const cache = new AtlassianTokenCache(clock);
  const foreground = new Map<AbortController, string>();
  const physical = new Set<Promise<unknown>>();
  const now = () => clock.now().getTime();
  const track = (work: Promise<unknown>) => {
    if (physical.size >= 8) deny();
    physical.add(work);
    const settle = () => physical.delete(work);
    void work.then(settle, settle);
    settings.track(work);
  };
  function invalidate(connectorId?: string) {
    cache.invalidate(connectorId);
    for (const [controller, id] of foreground) {
      if (connectorId === undefined || connectorId === id) controller.abort();
    }
  }
  settings.signal.addEventListener("abort", () => invalidate(), { once: true });

  async function material(ref: SecretReference, proof: string, signal: AbortSignal, authorize: () => Promise<unknown>,
    beforeRead?: () => void) {
    if (beforeRead) {
      await authorize();
      beforeRead();
      if (signal.aborted) deny();
    }
    const reader = await storage.reader();
    try {
      await authorize();
      beforeRead?.();
      if (signal.aborted) deny();
      const value = await reader.readExact(ref, "atlassian-delegated-oauth", signal);
      if (value.authentication !== "atlassian-delegated-oauth" || !matchesResubmissionProof(receiptKey, ref, value, proof)) {
        throw new AtlassianFailure("invalid-credential");
      }
      return value.refreshToken;
    } finally { reader.close(); }
  }

  async function current(tx: TransactionContext, actor: Attribution, id: string) {
    settings.currentConfig();
    const binding = await repo.operational(tx, actor, id);
    await refresh.authorize(tx, binding.reservation);
    settings.currentConfig();
    return binding;
  }

  return {
    invalidate,
    taskTarget(owner: Attribution, enrollmentId: string) {
      return runtime.transaction("atlassian-foreground-jira-target", async tx => {
        const active = await current(tx, owner, enrollmentId);
        const policy = (await new IamState(tx, owner.organisationId).organisation())?.connectorPolicy;
        const evidence = active.row.evidence?.observation;
        const project = evidence?.product === "jira" && evidence.projects.length === 1 ? evidence.projects[0] : undefined;
        if (active.row.data.profile !== jiraTaskCreationOAuthProfile || !project?.canCreateTask ||
            !policy?.allowIndependentJiraTaskCreation || policy.revision === undefined) return deny();
        const target = IndependentJiraTaskPreparationDto.shape.target.parse({ binding: active.pin,
          profile: jiraTaskCreationOAuthProfile, projectId: project.id, configurationId: application.id,
          organisationPolicyRevision: policy.revision });
        return { target, projectKey: project.key };
      });
    },
    verificationKey: sourceSigning.verificationKey,
    async fenceConfluenceSource(tx: TransactionContext, actor: Attribution, expected: ConfluenceSourceProjection) {
      const active = await current(tx,actor,expected.binding.id);
      if (fingerprint(projectConfluenceSource(active,expected.validUntil)) !== fingerprint(expected)) return deny();
      const rotation = await refresh.current(tx,active.reservation.generation,active.version.ref);
      if (rotation && rotation.outcome.phase !== "claimed") return deny();
    },
    authenticate(actor: Attribution) {
      const cacheKey = (value: Current, owner = actor) =>
        fingerprint([owner, value.authority, value.pin, value.version.ref, application.id]);

      function load(id: string) {
        return runtime.transaction("atlassian-operational-authority", tx => current(tx, actor, id));
      }

      async function activate(raw: unknown) {
        const command = input(atlassianSetupCommand, raw);
        const { snapshot, completed } = await repo.resume(actor, command, "operational");
        if (!completed) {
          const grant = snapshot.attempt?.grant;
          if (!grant || snapshot.row.data.progress !== "verified_inactive") deny();
          await material(grant.ref, grant.proof, settings.signal, () => repo.requireCurrent(actor, snapshot));
          const vault = await storage.loadVault?.();
          await repo.activate(actor, command, snapshot, async (tx, attempt, reservation) => {
            if (!attempt.grant || fingerprint(attempt.grant) !== fingerprint(grant)) deny();
            await refresh.authorize(tx, reservation);
            await lifecycle.publishAtlassianVersion(tx, actor, attempt.binding, grant.ref, grant.command.operationId, grant.proof, null, vault);
          });
        }
        return (await load(command.id)).pin;
      }

      async function withForeground<T>(connectorId: string, credentialVersion: string, cancellation: AbortSignal | undefined,
        work: (signal: AbortSignal) => Promise<T>) {
        if (foreground.size >= 16 || physical.size >= 8 || cancellation?.aborted) deny();
        const controller = new AbortController();
        foreground.set(controller, connectorId);
        try {
          return await work(AbortSignal.any([controller.signal, ...(cancellation ? [cancellation] : [])]));
        } catch (error) {
          cache.invalidate(connectorId, credentialVersion);
          if (error instanceof MissingJiraTaskAccess) throw new AtlassianFailure("expired-credential");
          if (error instanceof AtlassianFailure) throw error;
          deny();
        } finally { foreground.delete(controller); }
      }

      type Observation = {
        binding: AtlassianOperationalBinding;
        evidence: AtlassianVerificationResult;
        transport: AtlassianTransport;
        requestsLeft(): number;
      };

      async function withAccess<T>(requestPin: AtlassianOperationalBinding, deadline: number, requestBudget: number,
        cancellation: AbortSignal, select: (selected: AtlassianSelection, profile: AtlassianOAuthProfile) => AtlassianSelection,
        permits: (operation: Parameters<VerificationAuthority["assertCurrent"]>[0], current: Current["pin"]) => boolean,
        observe: (observation: Observation) => Promise<T>,
        execution?: { fence(tx: TransactionContext, binding: AtlassianOperationalBinding): Promise<void>; remainingMS(): number; checkLocal(): void },
        taskCreation?: "prepare" | "eligibility") {
        const end = Math.min(deadline, now() + 30_000);
        let credentialUntil = Infinity;
        const signal = AbortSignal.any([settings.signal, cancellation, AbortSignal.timeout(Math.max(0, end - now()))]);
        const remainingMS = (until = Infinity) => signal.aborted ? 0 : Math.min(
          Math.min(end, credentialUntil, until) - now(), execution?.remainingMS() ?? Infinity
        );
        const check = () => {
          settings.currentConfig();
          execution?.checkLocal();
          if (signal.aborted || remainingMS() <= 0) throw new AtlassianFailure("cancelled");
        };
        let remaining = requestBudget;
        const reserve = () => {
          check();
          if (!remaining) deny();
          settings.reserve?.();
          remaining--;
          check();
        };
        const authorized = async (tx: TransactionContext, pin: AtlassianOperationalBinding) => {
          check();
          await execution?.fence(tx, pin);
          const observed = await current(tx, actor, pin.id);
          if (fingerprint(observed.pin) !== fingerprint(pin)) deny();
          credentialUntil = Math.min(credentialUntil, observed.deadline);
          check();
          return observed;
        };
        const budget = (until = Infinity) => ({ signal, remainingMS: () => remainingMS(until) });
        let active = await runtime.transaction("atlassian-action-admission", tx => authorized(tx, requestPin), "snapshot", budget());
        const selection = select(active.selection, active.row.data.profile);
        const inTransaction = async (tx: TransactionContext) => {
          const observed = await authorized(tx, active.pin);
          if (observed.authority !== active.authority || fingerprint(observed.operation) !== fingerprint(active.operation)) deny();
          return observed;
        };
        const transact = async <R>(action: string, work: (tx: TransactionContext, row: Current) => Promise<R>, until = Infinity) => {
          const result = await runtime.transaction("atlassian-" + action,
            async tx => work(tx, await inTransaction(tx)), "snapshot", budget(until));
          check();
          if (now() >= until) deny();
          return result;
        };

        const usable = async () => {
          const observed = await transact("action-check", async (tx, row) => {
            const attempt = await refresh.current(tx, row.reservation.generation, row.version.ref);
            if (attempt && attempt.outcome.phase !== "claimed") deny();
            return row;
          });
          check();
          return observed;
        };

        async function acquire(attemptId: string): Promise<AtlassianAccess | null> {
          const claim = await transact("refresh-claim", (tx, row) =>
            refresh.claim(tx, row.reservation.generation, row.version.ref,
              fingerprint(["atlassian-refresh-v1", row.reservation.generation, row.version.ref.versionId, attemptId]),
              row.authority, now() + Math.min(remainingMS(), 15_000)));
          if ("unavailable" in claim) throw new AtlassianFailure(claim.unavailable);
          let held: AtlassianRefreshAttempt = claim.held;
          function assertClaim(tx: TransactionContext, row: Current) {
            return refresh.current(tx, row.reservation.generation, row.version.ref).then(found => {
              if (!found || fingerprint(found) !== fingerprint(held) || now() >= held.deadline) deny();
              return found;
            });
          }

          const checkClaim = () => transact("refresh-custody-fence", assertClaim, held.deadline);
          const checkHeld = () => {
            check();
            if (now() >= held.deadline) deny();
          };
          let token: AtlassianAccess | null = null;
          let replacement: z.infer<typeof atlassianRefreshMaterial> | undefined;
          if (held.outcome.phase === "claimed") {
            const previous = await material(active.version.ref, active.operation.proof, signal, checkClaim, execution && checkHeld);
            await checkClaim();
            checkHeld();
            const clientSecret = await interruptible(settings.readClientSecret(application.clientSecretReference), signal);
            try {
              const exchanged = await refreshAtlassianGrant(settings.send, clock, application, active.row.data.profile,
                previous, clientSecret, {
                  signal, deadline: held.deadline, reserve, track,
                  async assertCurrent() {
                    held = await transact("refresh-dispatch-fence", async (tx, row) => {
                      const exact = await assertClaim(tx, row);
                      return exact.outcome.phase === "claimed" ? refresh.advance(tx, exact, { phase: "dispatched" }) : exact;
                    }, held.deadline);
                    checkHeld();
                    return signal;
                  }
                });
              token = exchanged;
              replacement = atlassianRefreshMaterial.parse({
                authentication: "atlassian-delegated-oauth", grantVersion: atlassianRefreshMaterial.shape.grantVersion.value,
                refreshToken: exchanged.refreshToken
              });
            } catch (error) {
              if (held.outcome.phase !== "claimed") {
                const code = error instanceof AtlassianFailure ? error.code : "unknown-refresh-exchange";
                await transact("refresh-block", async (tx, row) => refresh.block(tx, await assertClaim(tx, row),
                  code === "invalid-credential" ? "rejected" : code === "insufficient-scope" ? "scope-withdrawn" : "outcome-unknown"), held.deadline)
                  .catch(() => { /* The durable dispatch marker still prevents replay. */ });
              }
              throw error;
            }
            const ref = versionReference(active.attempt.binding, held.attemptId, storage.provider);
            const proof = resubmissionProof(receiptKey, ref, replacement);
            held = await transact("refresh-intent", async (tx, row) =>
              refresh.advance(tx, await assertClaim(tx, row), { phase: "admitting", intent: { ref, proof } }), held.deadline);
          }

          if (held.outcome.phase !== "admitting" && held.outcome.phase !== "storage-uncertain") deny();
          const { intent } = held.outcome;
          const command: StorageCommand = { operationId: held.attemptId, connectorId: active.pin.id,
            expectedRevision: active.credential.revision, expiresAt: active.version.expiresAt };
          const fence = async (tx: TransactionContext) => {
            const row = await inTransaction(tx);
            await assertClaim(tx, row);
            return now() + remainingMS(held.deadline);
          };
          const physicalGuard = { beforePhysical: checkHeld, budget: budget(held.deadline) };
          if (!replacement) {
            const admitted = await transact("refresh-recovery-admission", async (tx, row) => {
              const exact = await assertClaim(tx, row);
              if (await lifecycle.atlassianRotationAdmitted(tx, row.attempt.binding, command, intent)) return true;
              if (exact.outcome.phase !== "admitting") deny();
              // Admission contends on the same grant and checks this exact claim in its transaction.
              await refresh.advance(tx, exact, { phase: "reauthorization-required", intent, reason: "successor-not-admitted" });
              return false;
            }, held.deadline);
            if (!admitted) throw new AtlassianFailure("reauthorization-required");
          }
          const recoveryOutcome = (outcome: Extract<AtlassianRefreshAttempt["outcome"],
            { phase: "storage-uncertain" | "reauthorization-required" }>) => transact("refresh-recovery-outcome",
            async (tx, row) => refresh.advance(tx, await assertClaim(tx, row), outcome), held.deadline);
          const inspector = storage.inspector();
          try {
            let stored;
            if (replacement) {
              const writer = await storage.writer();
              try {
                stored = await lifecycle.storeAtlassianRotation(actor, active.attempt, active.pin.setupRevision, active.version.ref,
                  command, intent.proof, replacement, writer, inspector, fence, signal, physicalGuard);
              } finally { writer.close(); }
            } else {
              stored = await lifecycle.reconcileAtlassianRotation(actor, active.attempt, active.pin.setupRevision, active.version.ref,
                command, intent.proof, inspector, fence, physicalGuard).catch(error => {
                if (error instanceof SecretFailure) return "unknown";
                throw error;
              });
            }
            if (stored !== "stored") {
              if (held.outcome.phase !== "storage-uncertain") await recoveryOutcome({ phase: "storage-uncertain", intent });
              throw new AtlassianFailure("refresh-storage-pending");
            }
            try {
              await material(intent.ref, intent.proof, signal, checkClaim, checkHeld);
            } catch (error) {
              if (error instanceof AtlassianFailure && error.code === "invalid-credential") {
                await recoveryOutcome({ phase: "reauthorization-required", intent, reason: "successor-proof-mismatch" });
                throw new AtlassianFailure("reauthorization-required");
              }
              if (!(error instanceof SecretFailure)) throw error;
              if (held.outcome.phase !== "storage-uncertain") await recoveryOutcome({ phase: "storage-uncertain", intent });
              throw new AtlassianFailure("refresh-storage-pending");
            }
          } finally { inspector.close(); }
          const vault = await storage.loadVault?.();
          await transact("refresh-publish", async (tx, row) => {
            const exact = await assertClaim(tx, row);
            await lifecycle.publishAtlassianVersion(tx, actor, row.attempt.binding, intent.ref, command.operationId,
              intent.proof, row.version.ref, vault);
            await refresh.advance(tx, exact, { phase: "committed", intent });
            check();
          }, held.deadline);
          const successor = await runtime.transaction("atlassian-action-successor",
            tx => authorized(tx, { ...active.pin, credentialVersion: intent.ref.versionId }), "snapshot", budget());
          if (successor.authority !== active.authority ||
            successor.pin.accessRevision !== active.pin.accessRevision || successor.pin.grantGeneration !== active.pin.grantGeneration) deny();
          cache.invalidate(active.pin.id, active.pin.credentialVersion);
          active = successor;
          return token && { accessToken: token.accessToken, expiresAt: token.expiresAt };
        }

        const key = cacheKey(active);
        let token = cache.get(key);
        if (token && taskCreation === "prepare") {
          const rotation = await transact("task-preparation-custody", (tx, row) =>
            refresh.current(tx, row.reservation.generation, row.version.ref));
          if (rotation && rotation.outcome.phase !== "claimed") token = undefined;
        }
        if (token) {
          await material(active.version.ref, active.operation.proof, signal, usable, execution && check);
        } else {
          if (taskCreation === "eligibility") throw new AtlassianFailure("expired-credential");
          token = await acquire(ids.next("atlassian-refresh")) ?? undefined;
          if (!token) token = await acquire(ids.next("atlassian-refresh")) ?? undefined;
        }
        if (!token || now() >= token.expiresAt) throw new AtlassianFailure("expired-credential");
        await usable();
        const enrollment: AtlassianVerificationEnrollment = {
          connection: { authentication: "atlassian-delegated-oauth", applicationId: application.applicationId,
            accountId: active.pin.accountId, cloudId: active.pin.cloudId, product: active.pin.product },
          scope: { ownership: "workspace", organisationId: actor.organisationId, workspaceId: actor.workspaceId,
            ownerId: actor.principalId, connectorId: active.pin.id, configurationRevision: active.pin.configurationRevision },
          credential: active.version.ref, originId: active.attempt.id, selection,
          ...(taskCreation && { jiraTaskCreation: true }),
          ...(active.row.data.profile === confluenceTreeOAuthProfile && { confluenceTrees: true }),
          ...(active.row.data.profile === "confluence-pages" && selection.product === "confluence" &&
            selection.selection.kind === "spaces" && { confluencePages: true })
        };
        const authority = {
          enrollment, signal, beforeDispatch: reserve, trackTransport: track,
          async assertCurrent(operation: Parameters<VerificationAuthority["assertCurrent"]>[0]) {
            if (!permits(operation, active.pin)) deny();
            await usable();
            return signal;
          }
        };
        const evidence = await verifier.verify(enrollment,
          { accessToken: token.accessToken, expiresAt: token.expiresAt, bindingFingerprint: atlassianEnrollmentFingerprint(enrollment) }, authority);
        if (evidence.coverage !== "complete") throw new AtlassianFailure("pagination-limit");
        const binding = atlassianOperationalBinding.parse(active.pin);
        const transport = new AtlassianTransport(settings.send, clock, authority, token.accessToken, token.expiresAt);
        const result = await observe({ binding, evidence, transport, requestsLeft: () => remaining });
        await material(active.version.ref, active.operation.proof, signal, usable, execution && check);
        await usable();
        cache.remember(cacheKey(active), token, active.pin.id, active.pin.credentialVersion);
        return result;
      }

      async function verify(raw: unknown, cancellation?: AbortSignal) {
        const { operation: _operation, target, deadline, requestBudget, ...pin } = input(atlassianVerificationAction, raw);
        return withForeground(pin.id, pin.credentialVersion, cancellation, signal =>
          withAccess(pin, deadline, requestBudget, signal, selected => selectionFor(selected, target),
            (operation, currentPin) => permitsObservation(operation, target, currentPin),
            async ({ binding, evidence }) => atlassianVerificationActionResult.parse({ binding, target, observedAt: evidence.observedAt })));
      }

      function selectJira(request: AtlassianJiraRead, selected: AtlassianSelection): AtlassianSelection {
        if (selected.product !== "jira" || request.projects.some(id => !selected.projectIds.includes(id))) deny();
        if ("projectId" in request.args && (request.projects.length !== 1 || request.projects[0] !== request.args.projectId)) deny();
        return { product: "jira", projectIds: request.projects };
      }

      async function runJira(raw: unknown, historical: boolean, cancellation?: AbortSignal) {
        const request = input(atlassianJiraRead, raw);
        const executionAuthority = settings.jiraExecutionAuthority;
        if (!executionAuthority) deny();
        return withForeground(request.id, request.credentialVersion, cancellation, async signal => {
          const remaining = Math.min(30_000, request.deadline - now());
          if (remaining <= 0) throw new AtlassianFailure("timeout");
          const bounded = AbortSignal.any([signal, settings.signal, AbortSignal.timeout(remaining)]);
          const pin = atlassianOperationalBinding.strip().parse(request);
          const execution = jiraExecutionRead(runtime, actor, clock, ids, executionAuthority, request, bounded,
            async (tx, resultPin, result) => {
              const fresh = await current(tx, actor, pin.id);
              if (fingerprint(fresh.pin) !== fingerprint(resultPin)) deny();
              selectJira(request, fresh.selection);
              if (result) {
                const rotation = await refresh.current(tx, fresh.reservation.generation, fresh.version.ref);
                if (rotation && rotation.outcome.phase !== "claimed") deny();
              }
              return fresh.deadline;
            });
          const prior = historical ? await execution.existing(pin) : null;
          if (!historical) await execution.admit(pin);
          const result = await withAccess(pin, request.deadline, request.requestBudget, bounded, selected => selectJira(request, selected),
            (operation, currentPin) => {
              if (operation === "disclosure" || operation.operation === "sites") return true;
              if (operation.operation === "jira-task-create") return false;
              if (operation.cloudId !== currentPin.cloudId || !operation.operation.startsWith("jira-")) return false;
              if ("projectId" in operation && !request.projects.includes(operation.projectId)) return false;
              if (operation.operation === "jira-permission" && !request.projects.includes(operation.id)) return false;
              return operation.operation !== "jira-search" || fingerprint(operation.projects) === fingerprint(request.projects);
            }, async ({ binding, evidence, transport }) => {
              if (evidence.product !== "jira") return deny();
              const result = await observeJiraRead(transport, request, receiptKey,
                [actor, binding.id, binding.enrollmentId, binding.configurationRevision, binding.grantGeneration, binding.cloudId],
                evidence.projects.map(row => atlassianProject.strip().parse(row)));
              return atlassianJiraReadResult.parse({ binding, observedAt: now(), result });
            }, { checkLocal: execution.checkLocal, remainingMS: execution.remainingMS, fence: tx => execution.fence(tx, historical) });
          if (prior) {
            if (fingerprint(prior.binding) !== fingerprint(result.binding) || fingerprint(prior.result) !== fingerprint(result.result)) deny();
            if (fingerprint(await execution.existing(result.binding)) !== fingerprint(prior)) deny();
          } else await execution.publish(result);
          settings.currentConfig();
          execution.checkLocal();
          return result;
        });
      }

      async function runConfluence(raw: unknown, historical: boolean, cancellation?: AbortSignal) {
        const request = input(atlassianConfluenceRead, raw);
        const authority = settings.confluenceExecutionAuthority;
        if (!authority) return deny();
        return withForeground(request.id, request.credentialVersion, cancellation, async signal => {
          const pin = atlassianOperationalBinding.strip().parse(request);
          const observation = confluenceReadObservation(request);
          const select = (selected: AtlassianSelection, profile: AtlassianOAuthProfile) =>
            selectConfluenceRead(request, selected, profile);
          const execution = confluenceExecutionRead(runtime, actor, clock, ids, authority, request, signal,
            async (tx, currentPin, result) => {
              const fresh = await current(tx, actor, pin.id);
              if (fingerprint(fresh.pin) !== fingerprint(currentPin)) return deny();
              select(fresh.selection, fresh.row.data.profile);
              if (result) {
                const rotation = await refresh.current(tx, fresh.reservation.generation, fresh.version.ref);
                if (rotation && rotation.outcome.phase !== "claimed") return deny();
              }
              return fresh.deadline;
            });
          const prior = historical ? await execution.existing(pin) : null;
          if (!historical) await execution.admit(pin);
          const result = await withAccess(pin, request.deadline, request.requestBudget, signal, select,
            observation.permits, async ({ binding, evidence, transport }) => {
              if (evidence.product !== "confluence") return deny();
              const result = await observation.observe(transport, evidence.spaces.map(space => atlassianSpace.strip().parse(space)));
              return atlassianConfluenceReadResult.parse({ binding, observedAt: now(), result });
            }, { checkLocal: execution.checkLocal, remainingMS: execution.remainingMS, fence: tx => execution.fence(tx, historical) });
          if (prior) {
            if (fingerprint(prior.binding) !== fingerprint(result.binding) || fingerprint(prior.result) !== fingerprint(result.result) ||
                fingerprint(await execution.existing(result.binding)) !== fingerprint(prior)) return deny();
          } else await execution.publish(result);
          settings.currentConfig();
          execution.checkLocal();
          return result;
        });
      }

      async function acquireConfluenceSource(raw: unknown, cancellation?: AbortSignal) {
        const request = input(confluenceSourceRequest,raw);
        const end = Math.min(request.deadline,now() + 30_000);
        if (end <= now()) throw new AtlassianFailure("timeout");
        const active = await load(request.connectorId);
        return withForeground(active.pin.id,active.pin.credentialVersion,cancellation,async local => {
          const signal = AbortSignal.any([local,settings.signal,AbortSignal.timeout(Math.max(0,end - now()))]);
          const remainingMS = () => signal.aborted ? 0 : end - now();
          const checkLocal = () => { if (remainingMS() <= 0) deny(); settings.currentConfig(); };
          const admitted = await runtime.transaction("confluence-source-admit",tx =>
            admitConfluenceSource(runtime,tx,actor,clock,{ ...request,deadline: end }),"snapshot",{ signal,remainingMS });
          const { source, request: authority } = admitted;
          const selected = projectConfluenceSource(active);
          const checkpoint = resumeConfluenceSource(source,authority,selected,sourceSigning.verificationKey);
          const query = sourceQuery(selected,source.value);
          const observation = confluenceReadObservation(query);
          const select = (selected: AtlassianSelection, profile: AtlassianOAuthProfile) => selectConfluenceRead(query,selected,profile);
          async function fence(tx: TransactionContext) {
            checkLocal();
            await authority.fenceRead(tx);
            const saved = await new IamState(tx,actor.organisationId).one("source_bindings",
              { id: source.id,workspaceId: actor.workspaceId,revision: source.revision });
            if (!saved || fingerprint(saved.value) !== fingerprint(source.value)) return deny();
            checkLocal();
          }
          const acquired = await withAccess(active.pin,authority.deadline,confluenceReadLimits.requests,signal,select,observation.permits,
            async ({ binding,evidence,transport,requestsLeft }) => {
              if (evidence.product !== "confluence") return deny();
              const capture: ConfluenceCapture = { pages: [],failures: new Set(),requestsLeft,
                ...(checkpoint && { resume: { inventory: checkpoint.inventory,offset: checkpoint.snapshotIds.length } }) };
              try {
                await observation.observe(transport,evidence.spaces.map(space => atlassianSpace.strip().parse(space)),capture);
              } catch (error) {
                if (!(error instanceof AtlassianFailure) || error.code !== "page-inaccessible") throw error;
                capture.failures.add("page-unavailable");
              }
              return { binding,...capture,expiresAt: evidence.expiresAt };
            },{ fence,checkLocal,remainingMS });
          const resource = sourceProviderResource(source.value,true);
          if (!resource) return deny();
          const { binding } = acquired;
          const rootId = resource.kind === "page-tree" ? resource.providerResourceId.slice("tree:".length) : "";
          const batch = await authority.retrievalTransaction("confluence-source-seal",async rows => {
            const fresh = await current(rows.tx,actor,binding.id);
            const projection = projectConfluenceSource(fresh,Math.min(authority.deadline,acquired.expiresAt));
            if (fingerprint(projection.binding) !== fingerprint(binding)) return deny();
            const currentSource = await rows.one("source_bindings",{ id: source.id,revision: source.revision });
            if (!currentSource || fingerprint(currentSource.value) !== fingerprint(source.value)) return deny();
            const items = await Promise.all(acquired.pages.map(async ({ page,content }) => {
              const inspection = inspectJson({ title: page.title,content },guardrailLimits.providerBytes,{ content: true });
              if (inspection !== "allow" && inspection !== "instruction-like") throw new AtlassianFailure("malformed-response");
              return {
                externalResourceId: await sha256(JSON.stringify([binding.cloudId,page.id])),
                sourceLocator: "confluence:" + binding.cloudId + ":page:" + page.id,
                externalRevision: String(page.version),title: page.title,content,contentHash: await sha256(content),
                sourceUpdatedAt: page.updatedAt,
                metadata: { trust: "untrusted-external",kind: "connector",resourceId: binding.id,provider: "atlassian-confluence",
                  providerResourceId: resource.providerResourceId,credentialVersion: String(binding.accessRevision),
                  applicationId: application.applicationId,accountId: binding.accountId,cloudId: binding.cloudId,
                  spaceId: page.spaceId,pageId: page.id,parentId: page.parentId ?? "",rootId,normalizationVersion: "1" }
              };
            }));
            const { progress } = acquired;
            const remaining = progress ? progress.total - progress.offset - items.length : 0;
            const priorSnapshotIds = progress?.offset && checkpoint ? checkpoint.snapshotIds : [];
            const failures = new Set(acquired.failures);
            if (priorSnapshotIds.length && fingerprint(resumeConfluenceSource(currentSource,authority,projection,
                sourceSigning.verificationKey) ?? null) !== fingerprint(checkpoint ?? null)) return deny();
            if (!failures.size && !remaining && source.value.currentSnapshotIds.length) {
              const prior = priorSnapshotIds.length ? await rows.list("knowledge_snapshots",{ id: { $in: priorSnapshotIds } }) : [];
              if (prior.length !== priorSnapshotIds.length) return deny();
              const observed = new Set([...prior.map(row => row.value.externalResourceId),...items.map(item => item.externalResourceId)]);
              const current = await rows.list("knowledge_snapshots",{ id: { $in: source.value.currentSnapshotIds } });
              if (current.length !== source.value.currentSnapshotIds.length ||
                  current.some(row => !observed.has(row.value.externalResourceId))) failures.add("previous-page-unconfirmed");
            }
            const result = confluenceSourceBatch.parse({ acquisitionId: ids.next("confluence-source"),projection,items,
              failures: [...failures].sort(),priorSnapshotIds,remaining });
            await sealConfluenceSource(rows,authority,currentSource,result,sourceSigning.verificationKey,sourceSigning.sign,progress?.inventory);
            return result;
          },{ signal,remainingMS });
          checkLocal();
          return batch;
        });
      }

      async function taskConnector(tx: TransactionContext, owner: Attribution, target: IndependentJiraTaskTarget, key: string,
        check: JiraTaskCredentialCheck) {
        const operational = await current(tx, owner, target.binding.id);
        const policy = (await new IamState(tx, owner.organisationId).organisation())?.connectorPolicy;
        const evidence = operational.row.evidence?.observation;
        const project = evidence?.product === "jira" && evidence.projects.find(item => item.id === target.projectId);
        if (operational.row.data.profile !== jiraTaskCreationOAuthProfile || target.configurationId !== application.id ||
            policy?.allowIndependentJiraTaskCreation !== true || policy.revision !== target.organisationPolicyRevision ||
            fingerprint(operational.pin) !== fingerprint(target.binding) || operational.selection.product !== "jira" ||
            fingerprint(operational.selection.projectIds) !== fingerprint([target.projectId]) ||
            !project || project.key !== key || project.canCreateTask !== true) return deny();
        // Preparation delegates unresolved custody to the canonical refresh owner.
        if (check === "prepare") return operational.deadline;
        const rotation = await refresh.current(tx, operational.reservation.generation, operational.version.ref);
        if (rotation && rotation.outcome.phase !== "claimed") return deny();
        if (check === "binding") return operational.deadline;
        const cached = cache.get(cacheKey(operational, owner));
        if (!cached) throw new MissingJiraTaskAccess();
        return Math.min(operational.deadline, cached.expiresAt);
      }

      function taskAuthority(signal: AbortSignal) {
        if (!settings.jiraExecutionAuthority || !application.profiles.includes(jiraTaskCreationOAuthProfile)) return deny();
        return independentJiraTaskAuthority(runtime, actor, clock, ids, settings.jiraExecutionAuthority, taskConnector, signal);
      }

      async function withTaskVerification<T, R>(request: { target: IndependentJiraTaskTarget; deadline: number; args: { projectKey: string } },
        cancellation: AbortSignal | undefined, mode: "prepare" | "prepare-creation" | "eligibility" | "mutation",
        assess: (authority: ReturnType<typeof taskAuthority>, tx: TransactionContext, target: IndependentJiraTaskTarget) =>
          Promise<T & { validUntil: number }>,
        use: (access: { authority: ReturnType<typeof taskAuthority>; observation: Observation;
          budget: { signal: AbortSignal; remainingMS(): number };
          finish(): Promise<{ observed: T & { validUntil: number }; target: IndependentJiraTaskTarget; validUntil: number }> }) => Promise<R>,
        mutation?: JiraTaskCreationOperation) {
        const { target } = request, pin = target.binding;
        const prepares = mode === "prepare" || mode === "prepare-creation";
        const checksMetadata = mode === "prepare-creation" || mode === "mutation";
        return withForeground(pin.id, pin.credentialVersion, cancellation, async local => {
          let deadline = Math.min(request.deadline, now() + 30_000);
          const signal = AbortSignal.any([local, settings.signal, AbortSignal.timeout(Math.max(0, deadline - now()))]);
          const authority = taskAuthority(signal);
          const checkLocal = () => {
            settings.currentConfig();
            if (signal.aborted || now() >= deadline) deny();
          };
          const fence = async (tx: TransactionContext, binding: AtlassianOperationalBinding) => {
            checkLocal();
            const currentTarget = IndependentJiraTaskProposalDto.shape.target.parse({ ...target, binding });
            const observed = await assess(authority, tx, currentTarget);
            deadline = Math.min(deadline, observed.validUntil);
            checkLocal();
            return { observed, target: currentTarget };
          };
          const observation = await withAccess(pin, deadline, checksMetadata ? 86 : 68, signal,
            () => ({ product: "jira", projectIds: [target.projectId] }),
            (operation, current) => operation === "disclosure" || operation.operation === "sites" ||
              (operation.cloudId === current.cloudId && (operation.operation === "jira-identity" ||
                operation.operation === "jira-projects" || (operation.operation === "jira-permission" &&
                  operation.id === target.projectId && operation.taskCreation === true) ||
                (operation.operation === "jira-create-metadata" && operation.projectId === target.projectId && checksMetadata) ||
                (operation.operation === "jira-task-create" && mutation !== undefined && fingerprint(operation) === fingerprint(mutation)))),
            async observation => {
              const { evidence } = observation;
              const project = evidence.product === "jira" && evidence.projects[0];
              if (!project || project.id !== target.projectId || project.key !== request.args.projectKey ||
                  project.canCreateTask !== true) deny();
              deadline = Math.min(deadline, evidence.expiresAt);
              return observation;
            }, { fence: async (tx, binding) => { await fence(tx, binding); }, checkLocal, remainingMS: () => deadline - now() },
            prepares ? "prepare" : "eligibility");
          checkLocal();
          return use({ authority, observation, budget: { signal, remainingMS: () => deadline - now() }, async finish() {
            const result = await runtime.transaction("atlassian-jira-task-" + mode, tx => fence(tx, observation.binding), "snapshot", {
              signal, remainingMS: () => deadline - now()
            });
            checkLocal();
            return { ...result, validUntil: deadline };
          } });
        });
      }

      async function prepareTask(raw: unknown, cancellation: AbortSignal | undefined, mode: "prepare" | "prepare-creation") {
        const draft = input(IndependentJiraTaskProposalDto, raw);
        let epoch: number | undefined;
        return withTaskVerification(draft, cancellation, mode, async (authority, tx, target) => {
          const current = await authority.prepare(tx, { ...draft, target });
          if (epoch !== undefined && current.epoch !== epoch) deny();
          epoch = current.epoch;
          return current;
        }, async ({ observation, finish }) => {
          if (mode === "prepare") {
            const { target, validUntil } = await finish();
            return IndependentJiraTaskPreparationDto.parse({
              target: IndependentJiraTaskPreparationDto.shape.target.strip().parse(target), validUntil
            });
          }
          const creation = await verifyJiraTaskMetadata(observation.transport, observation.binding.cloudId, draft.target.projectId);
          const { target, validUntil } = await finish();
          return IndependentJiraTaskCreationPreparationDto.parse({ target: { ...target, creation }, validUntil });
        });
      }

      async function checkIndependentJiraTask(raw: unknown, cancellation?: AbortSignal) {
        const request = input(IndependentJiraTaskEligibilityDto, raw);
        return withTaskVerification(request, cancellation, "eligibility", (authority, tx) => authority.fence(tx, request),
          async ({ finish }) => {
            const { observed, validUntil } = await finish();
            return IndependentJiraTaskEligibilityResultDto.parse({ ...observed, validUntil });
          });
      }

      async function createIndependentJiraTask(raw: unknown, cancellation?: AbortSignal) {
        const request = input(IndependentJiraTaskMutationDto, raw);
        const fixture = settings.jiraTaskFixture;
        if (!fixture) return deny();
        const outcome = () => taskAuthority(settings.signal).outcome(request);
        const existing = await outcome();
        if (existing.status !== "not-issued") return existing;
        const operation = buildJiraTaskOperation(request);
        try {
          await withTaskVerification(request, cancellation, "mutation", (authority, tx) => authority.fence(tx, request),
            async ({ authority, observation, budget }) => {
              const mutation = authority.mutation(request);
              const metadata = await verifyJiraTaskMetadata(observation.transport, observation.binding.cloudId, request.target.projectId)
                .catch(async (error: unknown) => {
                  if (error instanceof AtlassianFailure && error.code === "permission-unconfirmed") await mutation.invalidate(budget);
                  throw error;
                });
              if (fingerprint(metadata) !== fingerprint(request.target.creation)) {
                await mutation.invalidate(budget);
                throw new AtlassianFailure("fresh-approval-required");
              }
              await observation.transport.createJiraTask(operation, fixture, mutation.issue, mutation.settle);
            }, operation);
        } catch (error) {
          const recovered = await outcome().catch(() => undefined);
          if (recovered && recovered.status !== "not-issued" && recovered.status !== "fresh-approval-required") return recovered;
          throw error;
        }
        return outcome();
      }

      return {
        async requestIndependentJiraTaskApproval(raw: unknown) {
          return taskAuthority(settings.signal).request(input(IndependentJiraTaskProposalDto, raw));
        },
        async listIndependentJiraTaskApprovals(raw: unknown) {
          return taskAuthority(settings.signal).list(input(IndependentJiraTaskReviewDto, raw));
        },
        async resolveIndependentJiraTaskApproval(raw: unknown, resolution: unknown) {
          return taskAuthority(settings.signal).resolve(input(IndependentJiraTaskReviewDto, raw), resolution);
        },
        async admitIndependentJiraTask(raw: unknown, approvalId: unknown) {
          return taskAuthority(settings.signal).admit(input(IndependentJiraTaskProposalDto, raw),
            input(IndependentJiraTaskEligibilityDto.shape.approvalId, approvalId)).catch((error: unknown) => {
            if (error instanceof MissingJiraTaskAccess) throw new AtlassianFailure("expired-credential");
            throw error;
          });
        },
        prepareIndependentJiraTask: (raw: unknown, cancellation?: AbortSignal) => prepareTask(raw, cancellation, "prepare"),
        prepareIndependentJiraTaskCreation: (raw: unknown, cancellation?: AbortSignal) => prepareTask(raw, cancellation, "prepare-creation"),
        checkIndependentJiraTask, createIndependentJiraTask,
        recoverIndependentJiraTask: (raw: unknown) => taskAuthority(settings.signal).outcome(input(IndependentJiraTaskMutationDto, raw)),
        reconcileIndependentJiraTask: (raw: unknown) => taskAuthority(settings.signal).reconcile(input(IndependentJiraTaskMutationDto, raw)),
        activate, async binding(raw: unknown) { return (await load(input(atlassianSetupKey, raw).id)).pin; }, verify,
        readJira: (raw: unknown, cancellation?: AbortSignal) => runJira(raw, false, cancellation),
        retrieveJira: (raw: unknown, cancellation?: AbortSignal) => runJira(raw, true, cancellation),
        readConfluence: (raw: unknown, cancellation?: AbortSignal) => runConfluence(raw, false, cancellation),
        retrieveConfluence: (raw: unknown, cancellation?: AbortSignal) => runConfluence(raw, true, cancellation),
        async confluenceSourceInventory(raw: unknown) { return projectConfluenceSource(await load(input(atlassianSetupKey, raw).id)); },
        acquireConfluenceSource
      };
    }
  };
}
