import { MongoCredentialLifecycle, PersistenceError, fingerprint } from "@agentcontext/adapters-mongodb";
import type { Attribution, MongoInfrastructure, TransactionContext } from "@agentcontext/adapters-mongodb";
import { MongoAtlassianRefresh } from "@agentcontext/adapters-mongodb/atlassian-onboarding";
import type { AtlassianRefreshAttempt, MongoAtlassianSetup } from "@agentcontext/adapters-mongodb/atlassian-onboarding";
import {
  atlassianOperationalBinding, atlassianSetupCommand, atlassianSetupKey, atlassianVerificationAction,
  atlassianVerificationActionResult, type AtlassianVerificationAction
} from "@agentcontext/contracts/atlassian-onboarding";
import type { AtlassianSelection, AtlassianVerificationResult } from "@agentcontext/contracts/atlassian-verification";
import { atlassianRefreshMaterial, interruptible, matchesResubmissionProof, resubmissionProof, versionReference,
  type SecretReference, type StorageCommand } from "@agentcontext/credential-management";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import type { z } from "zod";
import type { composeStorage } from "../provider";
import { refreshAtlassianGrant, type AtlassianOAuthApplication } from "./oauth";
import { AtlassianFailure, type AtlassianSender, type VerificationAuthority } from "./transport";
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
  if (!("id" in operation)) return true; // Bounded identities and selected-target discovery use the existing verifier.
  switch (operation.operation) {
    case "jira-permission": return target.kind === "jira-project" && operation.id === target.projectId;
    case "confluence-space": return "spaceId" in target && operation.id === target.spaceId;
    case "confluence-page": return "pageId" in target && operation.id === target.pageId;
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
}

export async function composeAtlassianOperations(settings: Configuration) {
  const { runtime, repo, lifecycle, refresh, storage, application, receiptKey, clock, ids } = settings;
  const register = () => runtime.transaction("atlassian-register-application", tx => refresh.registerConfiguration(tx));
  await register().catch((error: unknown) => {
    if (error instanceof PersistenceError && error.code === "duplicate") return register();
    throw error;
  });
  const verifier = new AtlassianVerification(settings.send, clock, application.applicationId);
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

  async function material(ref: SecretReference, proof: string, signal: AbortSignal, authorize: () => Promise<unknown>) {
    const reader = await storage.reader();
    try {
      await authorize();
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
    authenticate(actor: Attribution) {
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

      async function verify(raw: unknown, cancellation?: AbortSignal) {
        const request = input(atlassianVerificationAction, raw);
        if (foreground.size >= 16 || physical.size >= 8 || cancellation?.aborted) deny();
        const controller = new AbortController();
        foreground.set(controller, request.id);
        try {
          return await verifyCurrent(request, AbortSignal.any([controller.signal, ...(cancellation ? [cancellation] : [])]));
        } catch (error) {
          cache.invalidate(request.id, request.credentialVersion);
          if (error instanceof AtlassianFailure) throw error;
          deny();
        } finally { foreground.delete(controller); }
      }

      async function verifyCurrent(request: AtlassianVerificationAction, cancellation: AbortSignal) {
        const { operation: _operation, target, deadline, requestBudget, ...requestPin } = request;
        const end = Math.min(deadline, now() + 30_000);
        const signal = AbortSignal.any([settings.signal, cancellation, AbortSignal.timeout(Math.max(0, end - now()))]);
        const check = () => {
          settings.currentConfig();
          if (signal.aborted || now() >= end) throw new AtlassianFailure("cancelled");
        };
        let remaining = requestBudget;
        const reserve = () => {
          check();
          if (!remaining) deny();
          settings.reserve?.();
          remaining--;
          check();
        };
        check();
        let active = await load(requestPin.id);
        if (fingerprint(active.pin) !== fingerprint(requestPin)) deny();
        const selection = selectionFor(active.selection, target);
        const cacheKey = (value: Current) => fingerprint([actor, value.authority, value.pin, value.version.ref, application.id]);
        const inTransaction = async (tx: TransactionContext) => {
          check();
          const observed = await current(tx, actor, active.pin.id);
          if (fingerprint(observed.pin) !== fingerprint(active.pin) || observed.authority !== active.authority ||
            fingerprint(observed.operation) !== fingerprint(active.operation)) deny();
          check();
          return observed;
        };
        const transact = <T>(action: string, work: (tx: TransactionContext, row: Current) => Promise<T>, until = end) =>
          runtime.transaction("atlassian-" + action, async tx => work(tx, await inTransaction(tx)), "snapshot",
            { signal, remainingMS: () => Math.min(end, active.deadline, until) - now() });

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
              row.authority, Math.min(end, row.deadline, now() + 15_000)));
          if (!claim) throw new AtlassianFailure("unknown-refresh-exchange");
          let held: AtlassianRefreshAttempt = claim;
          function assertClaim(tx: TransactionContext, row: Current) {
            return refresh.current(tx, row.reservation.generation, row.version.ref).then(found => {
              if (!found || fingerprint(found) !== fingerprint(held) || now() >= held.deadline) deny();
              return found;
            });
          }

          const checkClaim = () => transact("refresh-custody-fence", assertClaim);
          let token: AtlassianAccess | null = null;
          let replacement: z.infer<typeof atlassianRefreshMaterial> | undefined;
          if (held.outcome.phase === "claimed") {
            const previous = await material(active.version.ref, active.operation.proof, signal, checkClaim);
            await checkClaim();
            const clientSecret = await interruptible(settings.readClientSecret(application.clientSecretReference), signal);
            try {
              const exchanged = await refreshAtlassianGrant(settings.send, clock, application, active.row.data.profile,
                previous, clientSecret, {
                  signal, deadline: held.deadline, reserve, track,
                  async assertCurrent() {
                    held = await transact("refresh-dispatch-fence", async (tx, row) => {
                      const exact = await assertClaim(tx, row);
                      return exact.outcome.phase === "claimed" ? refresh.advance(tx, exact, { phase: "dispatched" }) : exact;
                    });
                    check();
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
                  code === "invalid-credential" ? "rejected" : code === "insufficient-scope" ? "scope-withdrawn" : "outcome-unknown"))
                  .catch(() => { /* The durable dispatch marker still prevents replay. */ });
              }
              throw error;
            }
            const ref = versionReference(active.attempt.binding, held.attemptId, storage.provider);
            const proof = resubmissionProof(receiptKey, ref, replacement);
            held = await transact("refresh-intent", async (tx, row) =>
              refresh.advance(tx, await assertClaim(tx, row), { phase: "admitting", intent: { ref, proof } }));
          }

          if (held.outcome.phase !== "admitting") deny();
          const { intent } = held.outcome;
          const command: StorageCommand = { operationId: held.attemptId, connectorId: active.pin.id,
            expectedRevision: active.credential.revision, expiresAt: active.version.expiresAt };
          const fence = async (tx: TransactionContext) => {
            const row = await inTransaction(tx);
            await assertClaim(tx, row);
            return Math.min(end, row.deadline, held.deadline);
          };
          const inspector = storage.inspector();
          try {
            if (replacement) {
              const writer = await storage.writer();
              try {
                await lifecycle.storeAtlassianRotation(actor, active.attempt, active.pin.setupRevision, active.version.ref,
                  command, intent.proof, replacement, writer, inspector, fence, signal);
              } finally { writer.close(); }
            } else {
              if (await inspector.inspect(intent.ref) !== "present") throw new AtlassianFailure("unknown-refresh-exchange");
              await lifecycle.reconcileAtlassianRotation(actor, active.attempt, active.pin.setupRevision, active.version.ref,
                command, intent.proof, inspector, fence);
            }
            await material(intent.ref, intent.proof, signal, checkClaim);
          } finally { inspector.close(); }
          const vault = await storage.loadVault?.();
          await transact("refresh-publish", async (tx, row) => {
            const exact = await assertClaim(tx, row);
            await lifecycle.publishAtlassianVersion(tx, actor, row.attempt.binding, intent.ref, command.operationId,
              intent.proof, row.version.ref, vault);
            await refresh.advance(tx, exact, { phase: "committed", intent });
            check();
          }, held.deadline);
          const successor = await load(active.pin.id);
          if (successor.version.ref.versionId !== intent.ref.versionId || successor.authority !== active.authority ||
            successor.pin.accessRevision !== active.pin.accessRevision || successor.pin.grantGeneration !== active.pin.grantGeneration) deny();
          cache.invalidate(active.pin.id, active.pin.credentialVersion);
          active = successor;
          return token && { accessToken: token.accessToken, expiresAt: token.expiresAt };
        }

        const key = cacheKey(active);
        let token = cache.get(key);
        if (token) {
          await material(active.version.ref, active.operation.proof, signal, usable);
        } else {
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
          credential: active.version.ref, originId: active.attempt.id, selection
        };
        const observation: AtlassianVerificationResult = await verifier.verify(enrollment,
          { accessToken: token.accessToken, expiresAt: token.expiresAt, bindingFingerprint: atlassianEnrollmentFingerprint(enrollment) }, {
            enrollment, signal, beforeDispatch: reserve, trackTransport: track,
            async assertCurrent(operation) {
              if (!permitsObservation(operation, target, active.pin)) deny();
              await usable();
              return signal;
            }
          });
        if (observation.coverage !== "complete") throw new AtlassianFailure("pagination-limit");
        await material(active.version.ref, active.operation.proof, signal, usable);
        await usable();
        const binding = atlassianOperationalBinding.parse(active.pin);
        cache.remember(cacheKey(active), token, active.pin.id, active.pin.credentialVersion);
        return atlassianVerificationActionResult.parse({ binding, target, observedAt: observation.observedAt });
      }

      return { activate, async binding(raw: unknown) { return (await load(input(atlassianSetupKey, raw).id)).pin; }, verify };
    }
  };
}
