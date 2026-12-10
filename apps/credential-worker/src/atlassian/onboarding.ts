import { createHash } from "node:crypto";
import { IamState, MongoCredentialLifecycle, fingerprint, verifyFoundation } from "@agentcontext/adapters-mongodb";
import type { Attribution, MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { atlassianReservation, MongoAtlassianGrantRegistry, MongoAtlassianRefresh, MongoAtlassianSetup } from "@agentcontext/adapters-mongodb/atlassian-onboarding";
import type { AtlassianSetupSnapshot } from "@agentcontext/adapters-mongodb/atlassian-onboarding";
import {
  atlassianCallbackContinuation, atlassianOAuthProfile, atlassianProductForProfile, confluenceTreeOAuthProfile, jiraTaskCreationOAuthProfile,
  atlassianPageCandidate, atlassianSelectResources,
  atlassianScopesByProfile, atlassianSelectSite, atlassianSetupCommand, atlassianSetupCreate, atlassianSetupKey,
  atlassianSetupVersion
} from "@agentcontext/contracts/atlassian-onboarding";
import type { AtlassianSetupCommand } from "@agentcontext/contracts/atlassian-onboarding";
import { atlassianAccountCandidate, atlassianManagementPageSize, atlassianManagementQuery } from "@agentcontext/contracts";
import type { AtlassianConnection, AtlassianSelection } from "@agentcontext/contracts/atlassian-verification";
import {
  atlassianRefreshMaterial, configuredProvider, internalId, interruptible, matchesResubmissionProof, resubmissionProof,
  versionReference
} from "@agentcontext/credential-management";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import type { z } from "zod";
import { credentialPermission } from "../permission";
import { composeStorage } from "../provider";
import { credentialActor, credentialReadActor } from "../session";
import type { credentialSessionProof } from "../session";
import {
  atlassianOAuthApplication, authorizationUrl, callbackQuery, exchangeAuthorizationCode
} from "./oauth";
import type { AtlassianCallback } from "./oauth";
import { composeAtlassianOperations } from "./operations";
import { createForegroundJiraTasks } from "./foreground-jira";
import type { JiraExecutionAuthority } from "./jira-execution";
import { AtlassianFailure, AtlassianTransport } from "./transport";
import type { AtlassianSender, VerificationAuthority } from "./transport";
import {
  AtlassianVerification, atlassianEnrollmentFingerprint, observePendingAccount, observePendingResources, observePendingSites
} from "./verification";
import type { AtlassianVerificationEnrollment } from "./verification";

type CallbackContinuation = { organisationId: string; workspaceId: string; setupId: string; callback: AtlassianCallback; expiresAt: number };
type Access = { accessToken: string; expiresAt: number };
type TransientGrant = { token: Access; material: z.infer<typeof atlassianRefreshMaterial>; authority: string; expiresAt: number };
type Operation = Parameters<VerificationAuthority["assertCurrent"]>[0];

function inputOf<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, input: unknown) {
  const checked = schema.safeParse(input);
  if (!checked.success) throw new AtlassianFailure("invalid-configuration");
  return checked.data;
}

function sha(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function commandOf(value: AtlassianSetupCommand) {
  const { id, setupRevision, accessRevision, operationId } = value;
  return { id, setupRevision, accessRevision, operationId };
}

function connectionOf(row: AtlassianSetupSnapshot["row"], applicationId: string): AtlassianConnection {
  const { product, authentication, accountId, cloudId } = row.data;
  if (!accountId || !cloudId) throw new AtlassianFailure("invalid-configuration");
  return { product, authentication, applicationId, accountId, cloudId };
}

function eligible(selection: AtlassianSelection, profile: z.infer<typeof atlassianOAuthProfile>) {
  if (selection.product !== atlassianProductForProfile(profile)) return false;
  if (selection.product === "jira") return profile === jiraTaskCreationOAuthProfile
    ? selection.projectIds.length === 1 : selection.projectIds.length > 0;
  if (profile === confluenceTreeOAuthProfile) return selection.selection.kind === "page-tree";
  return selection.selection.kind === "spaces" ? selection.selection.spaceIds.length > 0 :
    profile === "confluence-pages";
}

export interface AtlassianOnboardingConfiguration {
  /** Protected deployment supplies the current trusted configuration, independently of the caller. */
  currentApplication(): unknown;
  readClientSecret(reference: string): Promise<string>;
  entropy(): Uint8Array;
  receiptKey: Uint8Array;
  send: AtlassianSender;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  trackTransport?(work: Promise<unknown>): void;
  reserveTransport?(): void;
  /** Internal synthetic fixture seam. Deployment entry points have no operational sender. */
  operationalFixtures?: true;
  /** The trusted deterministic host supplies the same execution authority used to admit the invocation. */
  jiraExecutionAuthority?: JiraExecutionAuthority;
  confluenceExecutionAuthority?: JiraExecutionAuthority;
}

/** Compose only in the protected offline worker. There are no default network senders or public routes. */
export async function composeAtlassianOnboarding(runtime: MongoInfrastructure, grantRegistryRuntime: MongoInfrastructure,
  clock: Clock, ids: IdGenerator, settings: AtlassianOnboardingConfiguration) {
  const application = inputOf(atlassianOAuthApplication, settings.currentApplication());
  const receiptKey = Uint8Array.from(settings.receiptKey);
  if ((settings.jiraExecutionAuthority || settings.confluenceExecutionAuthority || application.profiles.includes(jiraTaskCreationOAuthProfile) ||
    application.profiles.includes(confluenceTreeOAuthProfile)) &&
    !settings.operationalFixtures) throw new AtlassianFailure("invalid-configuration");
  if (settings.operationalFixtures && (settings.env.CREDENTIAL_PROVIDER_MODE !== "local-test" ||
    !runtime.sharesCredentialFixture(grantRegistryRuntime))) throw new AtlassianFailure("invalid-configuration");
  if (receiptKey.length !== 32 || grantRegistryRuntime.db.databaseName !== application.grantRegistryDatabase ||
    (configuredProvider(settings.env.SECRET_MANAGEMENT_PROVIDER) === "aws-secrets-manager" &&
    settings.env.CREDENTIAL_PROVIDER_MODE !== "local-test")) throw new AtlassianFailure("invalid-configuration");
  for (const database of new Set([runtime.db, grantRegistryRuntime.db])) await verifyFoundation(database);
  const storage = await composeStorage(runtime, settings.env, clock, receiptKey);
  const pin = fingerprint(["atlassian-onboarding-v1", application, storage.provider]);
  const permission = credentialPermission(clock);
  const registry = new MongoAtlassianGrantRegistry(grantRegistryRuntime);
  const repo = new MongoAtlassianSetup(runtime, permission, clock, ids, storage.provider, {
    id: application.id, applicationId: application.applicationId, clientId: application.clientId,
    registryDatabase: application.grantRegistryDatabase,
    assertCurrent: currentConfig, pin, revision: application.revision, profiles: application.profiles
  }, registry);
  const lifecycle = new MongoCredentialLifecycle(runtime, clock, ids, permission, receiptKey,
    storage.provider, storage.loadVault, undefined, registry);
  const verifier = new AtlassianVerification(settings.send, clock, application.applicationId);
  const continuations = new Map<string, CallbackContinuation>();
  const access = new Map<string, Access>();
  const transient = new Map<string, TransientGrant>();
  const activities = new Map<string, Set<AbortController>>();
  const stopping = settings.signal ?? new AbortController().signal;
  const pendingTransport = new Set<Promise<unknown>>();

  const discardVolatile = () => { transient.clear(); access.clear(); continuations.clear(); };
  stopping.addEventListener("abort", discardVolatile, { once: true });

  function currentConfig() {
    const current = inputOf(atlassianOAuthApplication, settings.currentApplication());
    if (stopping.aborted || fingerprint(["atlassian-onboarding-v1", current, storage.provider]) !== pin) {
      discardVolatile();
      operations?.invalidate();
      throw new AtlassianFailure("authority-denied");
    }
  }

  function opaque() {
    const random = settings.entropy();
    if (!(random instanceof Uint8Array) || random.length !== 32) throw new AtlassianFailure("invalid-configuration");
    return Buffer.from(random).toString("base64url");
  }

  function clearExpired<T extends { expiresAt: number }>(cache: Map<string, T>) {
    const now = clock.now().getTime();
    for (const [key, value] of cache) {
      if (value.expiresAt <= now) cache.delete(key);
    }
  }

  function track(work: Promise<unknown>) {
    pendingTransport.add(work);
    const settled = () => pendingTransport.delete(work);
    void work.then(settled, settled);
    settings.trackTransport?.(work);
  }

  const operations = settings.operationalFixtures ? await composeAtlassianOperations({
    runtime, repo, lifecycle, storage, application, clock, ids, receiptKey, track,
    refresh: new MongoAtlassianRefresh(application.grantRegistryDatabase, registry, clock, {
      id: application.id, revision: application.revision, pin: fingerprint(application)
    }),
    currentConfig, readClientSecret: reference => settings.readClientSecret(reference),
    send: settings.send, signal: stopping, ...(settings.reserveTransport && { reserve: settings.reserveTransport }),
    ...(settings.jiraExecutionAuthority && { jiraExecutionAuthority: settings.jiraExecutionAuthority, jiraTaskFixture: settings.send }),
    ...(settings.confluenceExecutionAuthority && { confluenceExecutionAuthority: settings.confluenceExecutionAuthority })
  }) : undefined;

  const foregroundJira = operations && settings.jiraExecutionAuthority && application.profiles.includes(jiraTaskCreationOAuthProfile)
    ? createForegroundJiraTasks(runtime, clock, ids, settings.jiraExecutionAuthority, operations) : undefined;

  function invalidate(id: string, attemptId?: string) {
    operations?.invalidate(id);
    if (attemptId) { transient.delete(attemptId); access.delete(attemptId); }
    for (const activity of activities.get(id) ?? []) activity.abort();
  }

  async function within<T>(snapshot: AtlassianSetupSnapshot, work: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController(), id = snapshot.row.id;
    const set = activities.get(id) ?? new Set<AbortController>();
    activities.set(id, set);
    set.add(controller);
    try { return await work(AbortSignal.any([stopping, controller.signal])); }
    finally {
      set.delete(controller);
      if (!set.size) activities.delete(id);
    }
  }

  const current = async (actor: Attribution, snapshot: AtlassianSetupSnapshot) => {
    currentConfig();
    const result = await repo.requireCurrent(actor, snapshot);
    currentConfig();
    return result;
  };

  function authority(actor: Attribution, snapshot: AtlassianSetupSnapshot, signal: AbortSignal,
    permitted: (operation: Operation) => boolean): VerificationAuthority {
    return {
      signal,
      async assertCurrent(operation) {
        if (!permitted(operation)) throw new AtlassianFailure("authority-denied");
        await current(actor, snapshot);
        return signal;
      },
      beforeDispatch() { currentConfig(); settings.reserveTransport?.(); },
      trackTransport: track
    };
  }

  function scoped(snapshot: AtlassianSetupSnapshot, cloudId: string | undefined, preEnrollment = false) {
    const product = snapshot.row.data.product;
    return (op: Operation) => {
      if (op === "disclosure" || op.operation === "sites") return true;
      if (!cloudId || op.cloudId !== cloudId || !op.operation.startsWith(product + "-")) return false;
      if (preEnrollment) return op.operation === product + "-identity";
      return product === "jira" || op.operation === "confluence-identity" || op.operation === "confluence-spaces" ||
        op.operation === "confluence-space" || op.operation === "confluence-page";
    };
  }

  function materialFence(actor: Attribution, snapshot: AtlassianSetupSnapshot, retire = false) {
    return async (tx: Parameters<MongoAtlassianSetup["fence"]>[0]) => {
      currentConfig();
      const { deadline, authority } = await repo.fence(tx, actor, snapshot.row, retire ? "cleanup" : "manage");
      if (authority !== snapshot.authority) throw new AtlassianFailure("authority-denied");
      currentConfig();
      return deadline;
    };
  }

  async function admitted(actor: Attribution, snapshot: AtlassianSetupSnapshot, signal?: AbortSignal) {
    const latest = await current(actor, snapshot);
    const { attempt } = latest;
    const grant = await runtime.transaction("atlassian-admitted-receipt", async tx => {
      const fenced = await repo.fence(tx, actor, latest.row);
      if (fenced.authority !== latest.authority || attempt?.status !== "stored") throw new AtlassianFailure("authority-denied");
      return repo.assertStored(new IamState(tx, actor.organisationId), attempt);
    });
    const reader = await storage.reader();
    try {
      const material = inputOf(atlassianRefreshMaterial, await reader.readExact(grant.ref, "atlassian-delegated-oauth", signal));
      if (!matchesResubmissionProof(receiptKey, grant.ref, material, grant.proof)) throw new AtlassianFailure("invalid-credential");
    } finally { reader.close(); }
    await current(actor, snapshot);
    return grant;
  }

  function cached(snapshot: AtlassianSetupSnapshot) {
    clearExpired(access);
    const cachedGrant = snapshot.attempt && access.get(snapshot.attempt.id);
    if (!cachedGrant || cachedGrant.expiresAt !== snapshot.attempt?.grant?.accessExpiresAt) throw new AtlassianFailure("expired-credential");
    return cachedGrant;
  }

  async function selectedEvidence(actor: Attribution, snapshot: AtlassianSetupSnapshot, selection: AtlassianSelection, signal: AbortSignal) {
    const { row, attempt } = snapshot, connection = connectionOf(row, application.applicationId);
    const token = cached(snapshot), grant = await admitted(actor, snapshot, signal);
    if (!attempt || !eligible(selection, row.data.profile)) throw new AtlassianFailure("invalid-configuration");
    const enrollment: AtlassianVerificationEnrollment = {
      connection, scope: { ownership: "workspace", organisationId: row.organisationId,
        workspaceId: row.data.ownership.workspaceId, ownerId: row.data.ownerId, connectorId: row.id,
        configurationRevision: row.data.configurationRevision },
      originId: attempt.id, selection, credential: grant.ref,
      ...(row.data.profile === jiraTaskCreationOAuthProfile && { jiraTaskCreation: true as const }),
      ...(row.data.profile === confluenceTreeOAuthProfile && { confluenceTrees: true as const }),
      ...(row.data.profile === "confluence-pages" && selection.product === "confluence" &&
        selection.selection.kind === "spaces" && { confluencePages: true as const })
    };
    const observation = await verifier.verify(enrollment, { ...token, bindingFingerprint: atlassianEnrollmentFingerprint(enrollment) },
      { enrollment, ...authority(actor, snapshot, signal, scoped(snapshot, connection.cloudId)) });
    if (observation.coverage !== "complete") throw new AtlassianFailure("pagination-limit");
    await admitted(actor, snapshot, signal);
    return observation;
  }

  async function finishCallback(actor: Attribution, handle: unknown) {
    currentConfig();
    const input = inputOf(atlassianCallbackContinuation, handle);
    clearExpired(continuations);
    const key = sha(input.handle), staged = continuations.get(key);
    if (!staged || staged.organisationId !== actor.organisationId || staged.workspaceId !== actor.workspaceId) throw new AtlassianFailure("authority-denied");
    clearExpired(transient);
    if ("code" in staged.callback && transient.size >= 1024) throw new AtlassianFailure("authority-denied");
    const claim = await repo.claim(actor, staged.setupId, sha(staged.callback.state), "error" in staged.callback);
    continuations.delete(key);
    if ("error" in staged.callback) return claim.row.data;
    const { code } = staged.callback, attempt = claim.attempt;
    return within(claim, async signal => {
      let exchange: Awaited<ReturnType<typeof exchangeAuthorizationCode>>;
      try {
        const deadline = AbortSignal.timeout(Math.min(30_000, Math.max(0, claim.deadline - clock.now().getTime())));
        const secret = await interruptible(settings.readClientSecret(application.clientSecretReference), AbortSignal.any([signal, deadline]));
        let reserved = false;
        exchange = await exchangeAuthorizationCode(settings.send, clock, application, claim.row.data.profile,
          code, secret, {
            deadline: claim.deadline, signal, track,
            async assertCurrent() { await current(actor, claim); return signal; },
            reserve() {
              if (reserved) throw new AtlassianFailure("authority-denied");
              reserved = true;
              currentConfig();
              settings.reserveTransport?.();
            }
          });
      } catch (error) {
        const kind = error instanceof AtlassianFailure && ["invalid-credential", "insufficient-scope"].includes(error.code) ?
          "denied" : "unknown";
        return repo.recordExchange(actor, claim, { kind });
      }
      clearExpired(transient);
      const expiresAt = Math.min(exchange.expiresAt, attempt.expiresAt);
      if (transient.size >= 1024 || expiresAt <= clock.now().getTime()) return repo.recordExchange(actor, claim, { kind: "unknown" });
      const material = inputOf(atlassianRefreshMaterial, {
        authentication: "atlassian-delegated-oauth", grantVersion: 2, refreshToken: exchange.refreshToken
      });
      const result = await repo.recordExchange(actor, claim, { kind: "exchanged", accessExpiresAt: exchange.expiresAt });
      currentConfig();
      if (transient.size < 1024) transient.set(attempt.id, {
        token: { accessToken: exchange.accessToken, expiresAt: exchange.expiresAt }, material, authority: claim.authority, expiresAt
      });
      return result;
    });
  }

  function pendingGrant(actor: Attribution, snapshot: AtlassianSetupSnapshot) {
    clearExpired(transient);
    const { attempt } = snapshot;
    const available = attempt && transient.get(attempt.id);
    if (!attempt || !available || !["exchanged", "admitting"].includes(attempt.status) ||
      attempt.sessionId !== actor.sessionId || available.authority !== snapshot.authority ||
      available.token.expiresAt !== attempt.exchangeExpiresAt) return undefined;
    return available;
  }

  async function completeAdmission(actor: Attribution, snapshot: AtlassianSetupSnapshot, exchange?: TransientGrant) {
    const { row, attempt } = snapshot;
    if (attempt?.status !== "admitting") throw new AtlassianFailure("authority-denied");
    const inspector = storage.inspector();
    try {
      let result;
      const fence = materialFence(actor, snapshot);
      if (exchange) {
        const writer = await storage.writer();
        try {
          result = await lifecycle.prepareAtlassianSetup(actor, attempt, row.data.setupRevision, exchange.material, writer, inspector, fence);
        } finally { writer.close(); }
      } else {
        result = await lifecycle.reconcileAtlassianSetup(actor, attempt, row.data.setupRevision, inspector, fence);
      }
      if (result !== "stored") return null;
      transient.delete(attempt.id);
      clearExpired(access);
      if (exchange && access.size < 1024) access.set(attempt.id, exchange.token);
      currentConfig();
      return repo.confirmAdmission(actor, row.id, attempt.id, access.has(attempt.id));
    } finally { inspector.close(); }
  }

  async function settleRetirement(actor: Attribution, command: AtlassianSetupCommand, snapshot: AtlassianSetupSnapshot,
    attempt: NonNullable<AtlassianSetupSnapshot["attempt"]>, receiptAs = command) {
    const { row } = snapshot, reservation = atlassianReservation(attempt);
    if (attempt.status !== "retiring" || !reservation || row.data.setupRevision !== command.setupRevision ||
      row.data.accessRevision !== command.accessRevision) throw new AtlassianFailure("authority-denied");
    // Record the visit before provider work so an unobserved write or restart cannot pin recovery.
    await repo.visitRetirement(actor, command, attempt, row.retirementCursor);
    transient.delete(attempt.id);
    access.delete(attempt.id);
    if (attempt.grant) {
      const inspector = storage.inspector(), retirement = storage.retirement();
      try {
        const result = await lifecycle.retireAtlassianSetup(actor, attempt, row.data.setupRevision,
          inspector, retirement, materialFence(actor, snapshot, true));
        if (result !== "retirement-scheduled" && result !== "not-admitted") return row.data;
      } finally { inspector.close(); retirement.close(); }
    }
    await registry.release(reservation);
    return repo.finishRetirement(actor, command, attempt.id, receiptAs);
  }

  async function closeLostExchange(actor: Attribution, command: AtlassianSetupCommand, snapshot: AtlassianSetupSnapshot) {
    const status = await repo.prepareRetirement(actor, command, false);
    invalidate(command.id, snapshot.attempt?.id);
    const current = await repo.load(actor, status.id, status, "cleanup");
    if (current.attempt?.status !== "retiring") return status;
    const cleanup = commandOf({ ...status, operationId: sha("atlassian-recover-release:" + command.operationId) });
    return settleRetirement(actor, cleanup, current, current.attempt);
  }

  async function acquireForAdmission(actor: Attribution, snapshot: AtlassianSetupSnapshot, exchange: TransientGrant) {
    const attempt = snapshot.attempt, reservation = attempt && atlassianReservation(attempt);
    if (!attempt || !reservation) throw new AtlassianFailure("authority-denied");
    await current(actor, snapshot);
    const result = await registry.acquire(reservation);
    if (result === "closed") throw new AtlassianFailure("authority-denied");
    if (result === "occupied") {
      transient.delete(attempt.id);
      const status = await repo.grantConflict(actor, snapshot);
      const cleanup = commandOf({ ...status, operationId: sha("atlassian-conflict-cleanup:" + attempt.id) });
      try {
        const current = await repo.load(actor, status.id, status, "cleanup");
        if (current.attempt?.id === attempt.id) await settleRetirement(actor, cleanup, current, current.attempt);
      } catch {
        // The attempt stays due until a later exact reconciliation can close its generation.
      }
      throw new AtlassianFailure("grant-conflict");
    }
    const ref = versionReference(attempt.binding, attempt.id, storage.provider);
    const state = await repo.startAdmission(actor, snapshot, resubmissionProof(receiptKey, ref, exchange.material));
    const currentAdmission = await repo.load(actor, state.id, state);
    if (currentAdmission.attempt?.id !== attempt.id) throw new AtlassianFailure("authority-denied");
    return (await completeAdmission(actor, currentAdmission, exchange)) ?? state;
  }

  function management(actor: Attribution) {
    return {
      async list(input: unknown) {
        currentConfig();
        const { after } = inputOf(atlassianManagementQuery, input);
        return { ...await repo.list(actor, after, atlassianManagementPageSize), applicationId: application.applicationId, profiles: application.profiles,
          activationAvailable: operations !== undefined, jiraTasksAvailable: foregroundJira !== undefined };
      },
      create(input: unknown) {
        currentConfig();
        return repo.create(actor, inputOf(atlassianSetupCreate, input));
      },
      status(input: unknown) {
        currentConfig();
        return repo.status(actor, inputOf(atlassianSetupKey, input).id);
      },
      async begin(input: unknown, requestedProfile?: unknown) {
        currentConfig();
        const command = inputOf(atlassianSetupCommand, input);
        const snapshot = await repo.load(actor, command.id, undefined, "authorize");
        const profile = requestedProfile === undefined ? undefined : inputOf(atlassianOAuthProfile, requestedProfile);
        const state = opaque();
        const result = await repo.begin(actor, command, sha(state),
          authorizationUrl(application, profile ?? snapshot.row.data.profile, state), profile);
        if (result.authorizationUrl) invalidate(command.id, snapshot.attempt?.id);
        return result;
      },
      continueCallback: (input: unknown) => finishCallback(actor, input),
      async recover(input: unknown) {
        currentConfig();
        const command = inputOf(atlassianSetupCommand, input), snapshot = await repo.load(actor, command.id);
        const { row, attempt } = snapshot;
        if (row.data.progress === "exchanging") return repo.markInterrupted(actor, command);
        if (attempt?.status === "stored" && ["site_selection", "resource_selection"].includes(row.data.progress)) {
          clearExpired(access);
          if (!access.has(attempt.id)) return repo.requireReauthorization(actor, command);
        }
        if (!attempt || !["exchanged", "admitting"].includes(attempt.status)) return row.data;
        if (command.setupRevision !== row.data.setupRevision || command.accessRevision !== row.data.accessRevision) {
          throw new AtlassianFailure("authority-denied");
        }
        const exchange = pendingGrant(actor, snapshot);
        if (attempt.status === "exchanged" && exchange) {
          if (!attempt.reservation) return row.data;
          return acquireForAdmission(actor, { ...snapshot, deadline: Math.min(snapshot.deadline, exchange.expiresAt) }, exchange);
        }
        if (attempt.status === "admitting" && attempt.sessionId === actor.sessionId && attempt.exchangeExpiresAt !== null &&
          clock.now().getTime() < Math.min(attempt.expiresAt, attempt.exchangeExpiresAt)) {
          const settled = await completeAdmission(actor, snapshot, exchange);
          if (settled) return settled;
        }
        return closeLostExchange(actor, command, snapshot);
      },
      async discoverSites(input: unknown) {
        currentConfig();
        const version = inputOf(atlassianSetupVersion, input), snapshot = await repo.load(actor, version.id, version);
        return within(snapshot, async signal => {
          const pending = pendingGrant(actor, snapshot);
          const scopedSnapshot = pending ? { ...snapshot, deadline: Math.min(snapshot.deadline, pending.expiresAt) } : snapshot;
          const token = pending?.token ?? cached(snapshot);
          if (!pending) await admitted(actor, snapshot, signal);
          const transport = new AtlassianTransport(settings.send, clock,
            authority(actor, scopedSnapshot, signal, scoped(snapshot, undefined)), token.accessToken, token.expiresAt);
          return observePendingSites(transport, snapshot.row.data.product, atlassianScopesByProfile[snapshot.row.data.profile]);
        });
      },
      async inspectAccount(input: unknown) {
        currentConfig();
        const { cloudId, ...version } = inputOf(atlassianSelectSite.omit({ operationId: true }), input);
        const snapshot = await repo.load(actor, version.id, version);
        const { product, profile, accountId } = snapshot.row.data;
        return within(snapshot, async signal => {
          const pending = pendingGrant(actor, snapshot);
          const token = pending?.token ?? cached(snapshot);
          const scope = pending ? { ...snapshot, deadline: Math.min(snapshot.deadline, pending.expiresAt) } : snapshot;
          if (!pending) await admitted(actor, snapshot, signal);
          const transport = new AtlassianTransport(settings.send, clock,
            authority(actor, scope, signal, scoped(snapshot, cloudId, true)), token.accessToken, token.expiresAt);
          const sites = await observePendingSites(transport, product, atlassianScopesByProfile[profile]);
          if (!sites.sites.some(site => site.cloudId === cloudId)) throw new AtlassianFailure("site-inaccessible");
          const observed = await observePendingAccount(transport, product, cloudId, accountId ?? undefined);
          await current(actor, scope);
          return transport.finish(atlassianAccountCandidate, { cloudId, accountId: observed });
        });
      },
      async selectSite(input: unknown, expectedAccount?: string) {
        currentConfig();
        const { cloudId, ...command } = inputOf(atlassianSelectSite, input);
        const prior = await repo.resume(actor, command, "site-selected", cloudId);
        if (prior.completed) {
          if (expectedAccount !== undefined && prior.snapshot.row.data.accountId !== expectedAccount) throw new AtlassianFailure("account-mismatch");
          return prior.snapshot.row.data;
        }
        const snapshot = prior.snapshot, { row, attempt } = snapshot;
        if (!attempt) throw new AtlassianFailure("authority-denied");
        const pending = pendingGrant(actor, snapshot);
        if (attempt.status === "admitting") {
          if (expectedAccount !== undefined && attempt.reservation?.candidate.accountId !== expectedAccount) throw new AtlassianFailure("account-mismatch");
          if (fingerprint(attempt.reservation?.command) !== fingerprint({ ...command, cloudId })) {
            throw new AtlassianFailure("authority-denied");
          }
          return (await completeAdmission(actor, snapshot, pending)) ?? row.data;
        }
        return within(snapshot, async signal => {
          const token = pending?.token ?? cached(snapshot);
          const scope = pending ? { ...snapshot, deadline: Math.min(snapshot.deadline, pending.expiresAt) } : snapshot;
          if (!pending) await admitted(actor, snapshot, signal);
          const transport = new AtlassianTransport(settings.send, clock, authority(actor, scope, signal, scoped(snapshot, cloudId, true)),
            token.accessToken, token.expiresAt);
          const sites = await observePendingSites(transport, row.data.product, atlassianScopesByProfile[row.data.profile]);
          if (!sites.sites.some(site => site.cloudId === cloudId)) throw new AtlassianFailure("site-inaccessible");
          const observed = await observePendingAccount(transport, row.data.product, cloudId, row.data.accountId ?? expectedAccount);
          const { accountId } = await transport.finish(atlassianAccountCandidate, { cloudId, accountId: observed });
          if (expectedAccount !== undefined && accountId !== expectedAccount) throw new AtlassianFailure("account-mismatch");
          const grantKey = fingerprint(["atlassian-grant-v1", application.clientId, accountId]);
          const candidate = { accountId, cloudId, grantKey };
          await current(actor, scope);
          if (!pending) return repo.selectSite(actor, command, snapshot, candidate);
          const intent = await repo.reserveSiteIntent(actor, command, scope, candidate);
          return acquireForAdmission(actor, intent, pending);
        });
      },
      async discoverResources(input: unknown, candidate?: unknown) {
        currentConfig();
        const version = inputOf(atlassianSetupVersion, input), snapshot = await repo.load(actor, version.id, version);
        const page = candidate === undefined ? undefined : inputOf(atlassianPageCandidate, candidate);
        if (page && snapshot.row.data.profile !== "confluence-pages" && snapshot.row.data.profile !== confluenceTreeOAuthProfile) {
          throw new AtlassianFailure("insufficient-scope");
        }
        return within(snapshot, async signal => {
          const token = cached(snapshot), { row } = snapshot, connection = connectionOf(row, application.applicationId);
          await admitted(actor, snapshot, signal);
          const transport = new AtlassianTransport(settings.send, clock,
            authority(actor, snapshot, signal, scoped(snapshot, connection.cloudId)), token.accessToken, token.expiresAt);
          const sites = await observePendingSites(transport, row.data.product, atlassianScopesByProfile[row.data.profile]);
          if (!sites.sites.some(site => site.cloudId === connection.cloudId)) throw new AtlassianFailure("site-inaccessible");
          return observePendingResources(transport, connection, page);
        });
      },
      async selectResources(input: unknown) {
        currentConfig();
        const { selection, ...command } = inputOf(atlassianSelectResources, input);
        const prior = await repo.resume(actor, command, "resources-selected", selection);
        if (prior.completed) return prior.snapshot.row.data;
        const snapshot = prior.snapshot;
        return within(snapshot, async signal => {
          await selectedEvidence(actor, snapshot, selection, signal);
          return repo.selectResources(actor, command, snapshot, selection);
        });
      },
      async verify(input: unknown) {
        currentConfig();
        const command = inputOf(atlassianSetupCommand, input), prior = await repo.resume(actor, command, "verified");
        if (prior.completed) return prior.snapshot.row.data;
        const snapshot = prior.snapshot, { selection } = snapshot.row.data;
        if (!selection) throw new AtlassianFailure("invalid-configuration");
        return within(snapshot, async signal => {
          const observation = await selectedEvidence(actor, snapshot, selection, signal);
          return repo.verify(actor, command, snapshot, observation);
        });
      },
      async abandon(input: unknown) {
        currentConfig();
        const command = inputOf(atlassianSetupCommand, input);
        const previous = await repo.load(actor, command.id, undefined, "cleanup");
        const status = await repo.prepareRetirement(actor, command, true);
        invalidate(command.id, previous.attempt?.id);
        return status;
      },
      async recoverRetirement(input: unknown) {
        currentConfig();
        const command = inputOf(atlassianSetupCommand, input);
        const { snapshot, attempt, completed } = await repo.pendingRetirement(actor, command);
        if (completed) return snapshot.row.data;
        if (command.setupRevision !== snapshot.row.data.setupRevision || command.accessRevision !== snapshot.row.data.accessRevision) {
          throw new AtlassianFailure("authority-denied");
        }
        return attempt ? settleRetirement(actor, command, snapshot, attempt) : snapshot.row.data;
      },
      async retire(input: unknown) {
        currentConfig();
        const command = inputOf(atlassianSetupCommand, input);
        const retirementCommand = { ...command, operationId: sha("atlassian-retire-ready:" + command.operationId) };
        let { snapshot, attempt, completed } = await repo.pendingRetirement(actor, command);
        if (completed) return snapshot.row.data;
        if (snapshot.row.data.progress !== "abandoned" && snapshot.attempt &&
          !["retiring", "retired", "superseded"].includes(snapshot.attempt.status)) {
          const prepared = await repo.resume(actor, retirementCommand, "retirement-requested", undefined, "cleanup");
          if (!prepared.completed) {
            await repo.prepareRetirement(actor, retirementCommand, false);
            invalidate(command.id, snapshot.attempt.id);
          }
          ({ snapshot, attempt, completed } = await repo.pendingRetirement(actor, command));
          if (completed) return snapshot.row.data;
        } else if (attempt) {
          // A retry can carry the revision preceding its own durable retirement request.
          const prepared = await repo.resume(actor, retirementCommand, "retirement-requested", undefined, "cleanup");
          if (prepared.snapshot.row.data.setupRevision !== snapshot.row.data.setupRevision) throw new AtlassianFailure("authority-denied");
        }
        if (!attempt) return snapshot.row.data;
        const cleanup = commandOf({ ...snapshot.row.data, operationId: command.operationId });
        return settleRetirement(actor, cleanup, snapshot, attempt, command);
      }
    };
  }

  async function stageCallback(organisationId: string, query: unknown) {
    currentConfig();
    const callback = callbackQuery(query);
    clearExpired(continuations);
    if (continuations.size >= 1024) throw new AtlassianFailure("authority-denied");
    const { setupId, workspaceId } = await repo.checkCallback(inputOf(internalId, organisationId), sha(callback.state));
    const handle = opaque(), key = sha(handle);
    if (continuations.has(key)) throw new AtlassianFailure("invalid-configuration");
    continuations.set(key, { organisationId, workspaceId, setupId, callback, expiresAt: clock.now().getTime() + 60_000 });
    return { continuation: inputOf(atlassianCallbackContinuation, { handle }), workspaceId };
  }

  return {
    browser: settings.operationalFixtures && { redirectUri: application.redirectUri, stageCallback, now: () => clock.now().getTime() },
    knowledge: operations && {
      verificationKey: operations.verificationKey,
      fence: operations.fenceConfluenceSource,
      async inventory(organisationId: string, workspaceId: string, proof: { sessionToken: string }, connectorId: string) {
        currentConfig();
        const actor = await credentialReadActor(runtime,clock,organisationId,workspaceId,proof);
        return operations.authenticate(actor).confluenceSourceInventory({ id: connectorId });
      },
      async snapshot(organisationId: string, workspaceId: string, proof: z.input<typeof credentialSessionProof>,
        input: unknown, cancellation?: AbortSignal) {
        currentConfig();
        const actor = await credentialActor(runtime,clock,organisationId,workspaceId,proof);
        return operations.authenticate(actor).acquireConfluenceSource(input,cancellation);
      }
    },
    async readManagement(organisationId: string, workspaceId: string, proof: { sessionToken: string }) {
      currentConfig();
      const actor = await credentialReadActor(runtime, clock, inputOf(internalId, organisationId), inputOf(internalId, workspaceId), proof);
      return { list: management(actor).list };
    },
    async authenticate(organisationId: string, workspaceId: string, proof: z.input<typeof credentialSessionProof>) {
      currentConfig();
      const actor = await credentialActor(runtime, clock, inputOf(internalId, organisationId), inputOf(internalId, workspaceId), proof);
      return { ...management(actor), operational: operations?.authenticate(actor),
        jiraTask: foregroundJira && ((command: Parameters<typeof foregroundJira>[1], signal?: AbortSignal) => foregroundJira(actor, command, signal)) };
    },
    async stageCallback(organisationId: string, query: unknown) {
      return (await stageCallback(organisationId, query)).continuation;
    },
    async drain() {
      while (pendingTransport.size) await Promise.allSettled([...pendingTransport]);
    }
  };
}
