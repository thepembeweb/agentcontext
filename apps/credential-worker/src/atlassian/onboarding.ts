import { createHash } from "node:crypto";
import { IamState, MongoCredentialLifecycle, fingerprint, verifyFoundation } from "@agentcontext/adapters-mongodb";
import type { Attribution, MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { MongoAtlassianGrantRegistry, MongoAtlassianSetup } from "@agentcontext/adapters-mongodb/atlassian-onboarding";
import type { AtlassianSetupSnapshot } from "@agentcontext/adapters-mongodb/atlassian-onboarding";
import {
  atlassianCallbackContinuation, atlassianOAuthProfile, atlassianPageCandidate, atlassianSelectResources,
  atlassianScopesByProfile, atlassianSelectSite, atlassianSetupCommand, atlassianSetupCreate, atlassianSetupKey,
  atlassianSetupVersion
} from "@agentcontext/contracts/atlassian-onboarding";
import type { AtlassianSetupCommand } from "@agentcontext/contracts/atlassian-onboarding";
import type { AtlassianConnection, AtlassianSelection } from "@agentcontext/contracts/atlassian-verification";
import {
  atlassianRefreshMaterial, configuredProvider, internalId, interruptible, matchesResubmissionProof, resubmissionProof,
  versionReference
} from "@agentcontext/credential-management";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import type { z } from "zod";
import { credentialPermission } from "../permission";
import { composeStorage } from "../provider";
import { credentialActor } from "../session";
import type { credentialSessionProof } from "../session";
import {
  atlassianOAuthApplication, authorizationUrl, callbackQuery, exchangeAuthorizationCode
} from "./oauth";
import type { AtlassianCallback } from "./oauth";
import { AtlassianFailure, AtlassianTransport } from "./transport";
import type { AtlassianSender, VerificationAuthority } from "./transport";
import {
  AtlassianVerification, atlassianEnrollmentFingerprint, observePendingAccount, observePendingResources, observePendingSites
} from "./verification";
import type { AtlassianVerificationEnrollment } from "./verification";

type CallbackContinuation = { organisationId: string; setupId: string; callback: AtlassianCallback; expiresAt: number };
type Access = { accessToken: string; expiresAt: number };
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
  if (selection.product === "jira") return profile === "jira" && selection.projectIds.length > 0;
  return selection.selection.kind === "spaces" ? profile !== "jira" && selection.selection.spaceIds.length > 0 :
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
}

/** Compose only in the protected offline worker. There are no default network senders or public routes. */
export async function composeAtlassianOnboarding(runtime: MongoInfrastructure, grantRegistryRuntime: MongoInfrastructure,
  clock: Clock, ids: IdGenerator, settings: AtlassianOnboardingConfiguration) {
  const application = inputOf(atlassianOAuthApplication, settings.currentApplication());
  const receiptKey = Uint8Array.from(settings.receiptKey);
  if (receiptKey.length !== 32 || grantRegistryRuntime.db.databaseName !== application.grantRegistryDatabase ||
    (configuredProvider(settings.env.SECRET_MANAGEMENT_PROVIDER) === "aws-secrets-manager" &&
    settings.env.CREDENTIAL_PROVIDER_MODE !== "local-test")) throw new AtlassianFailure("invalid-configuration");
  for (const database of new Set([runtime.db, grantRegistryRuntime.db])) await verifyFoundation(database);
  const storage = await composeStorage(runtime, settings.env, clock, receiptKey);
  const pin = fingerprint(["atlassian-onboarding-v1", application, storage.provider]);
  const permission = credentialPermission(clock);
  const repo = new MongoAtlassianSetup(runtime, permission, clock, ids, storage.provider, {
    id: application.id, applicationId: application.applicationId, assertCurrent: currentConfig, pin,
    revision: application.revision, profiles: application.profiles
  });
  const registry = new MongoAtlassianGrantRegistry(grantRegistryRuntime);
  const lifecycle = new MongoCredentialLifecycle(runtime, clock, ids, permission, receiptKey, storage.provider, storage.loadVault);
  const verifier = new AtlassianVerification(settings.send, clock, application.applicationId);
  const continuations = new Map<string, CallbackContinuation>();
  const access = new Map<string, Access>();
  const activities = new Map<string, Set<AbortController>>();
  const stopping = settings.signal ?? new AbortController().signal;
  const pendingTransport = new Set<Promise<unknown>>();

  function currentConfig() {
    const current = inputOf(atlassianOAuthApplication, settings.currentApplication());
    if (stopping.aborted || fingerprint(["atlassian-onboarding-v1", current, storage.provider]) !== pin) {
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

  function invalidate(id: string) {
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
      return !preEnrollment || op.operation === product + "-identity";
    };
  }

  function materialFence(actor: Attribution, snapshot: AtlassianSetupSnapshot, retire = false) {
    return async (tx: Parameters<MongoAtlassianSetup["fence"]>[0]) => {
      currentConfig();
      const { deadline, authority } = await repo.fence(tx, actor, snapshot.row, retire);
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
      originId: attempt.id, selection, credential: grant.ref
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
    if (!staged || staged.organisationId !== actor.organisationId) throw new AtlassianFailure("authority-denied");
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
      const material = inputOf(atlassianRefreshMaterial, {
        authentication: "atlassian-delegated-oauth", grantVersion: 2, refreshToken: exchange.refreshToken
      });
      const ref = versionReference(attempt.binding, attempt.id, storage.provider);
      const outcome = await repo.recordExchange(actor, claim, {
        kind: "admitting", proof: resubmissionProof(receiptKey, ref, material), accessExpiresAt: exchange.expiresAt
      });
      clearExpired(access);
      if (access.size < 1024) access.set(attempt.id, { accessToken: exchange.accessToken, expiresAt: exchange.expiresAt });
      const snapshot = await repo.load(actor, claim.row.id, outcome);
      if (snapshot.attempt?.id !== attempt.id) throw new AtlassianFailure("authority-denied");
      const writer = await storage.writer(), inspector = storage.inspector();
      try {
        await lifecycle.prepareAtlassianSetup(actor, snapshot.attempt, outcome.setupRevision, material, writer, inspector,
          materialFence(actor, snapshot));
      } finally { writer.close(); inspector.close(); }
      currentConfig();
      return repo.confirmAdmission(actor, claim.row.id, attempt.id, access.has(attempt.id));
    });
  }

  function management(actor: Attribution) {
    return {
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
        const snapshot = await repo.load(actor, command.id, undefined, true);
        const profile = requestedProfile === undefined ? undefined : inputOf(atlassianOAuthProfile, requestedProfile);
        const state = opaque();
        const result = await repo.begin(actor, command, sha(state),
          authorizationUrl(application, profile ?? snapshot.row.data.profile, state), profile);
        if (result.authorizationUrl) invalidate(command.id);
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
        if (!attempt || attempt.status !== "admitting") return row.data;
        if (command.setupRevision !== row.data.setupRevision || command.accessRevision !== row.data.accessRevision) {
          throw new AtlassianFailure("authority-denied");
        }
        const inspector = storage.inspector();
        try {
          const status = await lifecycle.reconcileAtlassianSetup(actor, attempt, row.data.setupRevision, inspector,
            materialFence(actor, snapshot));
          if (status !== "stored") return row.data;
          return repo.confirmAdmission(actor, row.id, attempt.id, access.has(attempt.id));
        } finally { inspector.close(); }
      },
      async discoverSites(input: unknown) {
        currentConfig();
        const version = inputOf(atlassianSetupVersion, input), snapshot = await repo.load(actor, version.id, version);
        return within(snapshot, async signal => {
          const token = cached(snapshot);
          await admitted(actor, snapshot, signal);
          const transport = new AtlassianTransport(settings.send, clock, authority(actor, snapshot, signal, scoped(snapshot, undefined)),
            token.accessToken, token.expiresAt);
          return observePendingSites(transport, snapshot.row.data.product, atlassianScopesByProfile[snapshot.row.data.profile]);
        });
      },
      async selectSite(input: unknown) {
        currentConfig();
        const { cloudId, ...command } = inputOf(atlassianSelectSite, input);
        const prior = await repo.resume(actor, command, "site-selected", cloudId);
        if (prior.completed) return prior.snapshot.row.data;
        const snapshot = prior.snapshot;
        return within(snapshot, async signal => {
          const token = cached(snapshot);
          await admitted(actor, snapshot, signal);
          const { row, attempt } = snapshot;
          if (!attempt) throw new AtlassianFailure("invalid-configuration");
          const transport = new AtlassianTransport(settings.send, clock, authority(actor, snapshot, signal, scoped(snapshot, cloudId, true)),
            token.accessToken, token.expiresAt);
          const sites = await observePendingSites(transport, row.data.product, atlassianScopesByProfile[row.data.profile]);
          if (!sites.sites.some(site => site.cloudId === cloudId)) throw new AtlassianFailure("site-inaccessible");
          const accountId = await observePendingAccount(transport, row.data.product, cloudId, row.data.accountId ?? undefined);
          const grantKey = fingerprint(["atlassian-grant-v1", application.clientId, accountId]);
          await admitted(actor, snapshot, signal);
          const candidate = { accountId, cloudId, grantKey };
          const intent = await repo.reserveSiteIntent(actor, snapshot, candidate);
          await registry.reserve(grantKey, attempt.binding);
          return repo.selectSite(actor, command, intent, candidate);
        });
      },
      async discoverResources(input: unknown, candidate?: unknown) {
        currentConfig();
        const version = inputOf(atlassianSetupVersion, input), snapshot = await repo.load(actor, version.id, version);
        const page = candidate === undefined ? undefined : inputOf(atlassianPageCandidate, candidate);
        if (page && snapshot.row.data.profile !== "confluence-pages") throw new AtlassianFailure("insufficient-scope");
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
        const status = await repo.prepareRetirement(actor, command, true);
        invalidate(command.id);
        return status;
      },
      async recoverRetirement(input: unknown) {
        currentConfig();
        const command = inputOf(atlassianSetupCommand, input);
        const prior = await repo.resume(actor, command, "retirement-finished", undefined, true);
        if (prior.completed) return prior.snapshot.row.data;
        const { snapshot, attempt } = await repo.pendingRetirement(actor, command.id);
        const { row } = snapshot;
        if (!attempt) return row.data;
        if (row.data.setupRevision !== command.setupRevision || row.data.accessRevision !== command.accessRevision) {
          throw new AtlassianFailure("authority-denied");
        }
        access.delete(attempt.id);
        const inspector = storage.inspector(), retirement = storage.retirement();
        try {
          const result = await lifecycle.retireAtlassianSetup(actor, attempt, row.data.setupRevision,
            inspector, retirement, materialFence(actor, snapshot, true));
          if (result !== "retirement-scheduled" && result !== "not-admitted") return row.data;
        } finally { inspector.close(); retirement.close(); }
        return repo.finishRetirement(actor, command, attempt.id);
      },
      async retire(input: unknown) {
        currentConfig();
        const command = inputOf(atlassianSetupCommand, input);
        let snapshot = await repo.load(actor, command.id, undefined, true);
        const retirementCommand = { ...command, operationId: sha("atlassian-retire-ready:" + command.operationId) };
        if (snapshot.attempt?.status !== "retired") {
          const prepared = await repo.resume(actor, retirementCommand, "retirement-requested", undefined, true);
          snapshot = prepared.snapshot;
        }
        if (snapshot.row.data.progress !== "abandoned" && snapshot.attempt?.status !== "retiring" &&
          snapshot.attempt?.status !== "retired") {
          const status = await repo.prepareRetirement(actor, retirementCommand, false);
          invalidate(command.id);
          snapshot = await repo.load(actor, status.id, status, true);
        }
        const { attempt, row } = snapshot;
        const grantKey = row.grantKey ?? attempt?.siteCandidate?.grantKey;
        if (attempt?.status === "retired" && row.data.progress === "abandoned" && grantKey) {
          await registry.release(grantKey, attempt.binding);
          return row.data;
        }
        if (attempt?.status !== "retiring") return row.data;
        access.delete(attempt.id);
        const inspector = storage.inspector(), retirement = storage.retirement();
        try {
          const result = await lifecycle.retireAtlassianSetup(actor, attempt, row.data.setupRevision,
            inspector, retirement, materialFence(actor, snapshot, true));
          if (result !== "retirement-scheduled" && result !== "not-admitted") return row.data;
        } finally { inspector.close(); retirement.close(); }
        const status = await repo.finishRetirement(actor, commandOf({ ...command, setupRevision: row.data.setupRevision,
          accessRevision: row.data.accessRevision }), attempt.id);
        if (status.progress === "abandoned" && grantKey) await registry.release(grantKey, attempt.binding);
        return status;
      }
    };
  }

  return {
    async authenticate(organisationId: string, workspaceId: string, proof: z.input<typeof credentialSessionProof>) {
      currentConfig();
      const actor = await credentialActor(runtime, clock, inputOf(internalId, organisationId), inputOf(internalId, workspaceId), proof);
      return management(actor);
    },
    async stageCallback(organisationId: string, query: unknown) {
      currentConfig();
      const callback = callbackQuery(query);
      clearExpired(continuations);
      if (continuations.size >= 1024) throw new AtlassianFailure("authority-denied");
      const setupId = await repo.checkCallback(inputOf(internalId, organisationId), sha(callback.state));
      const handle = opaque(), key = sha(handle);
      if (continuations.has(key)) throw new AtlassianFailure("invalid-configuration");
      continuations.set(key, { organisationId, setupId, callback, expiresAt: clock.now().getTime() + 60_000 });
      return inputOf(atlassianCallbackContinuation, { handle });
    },
    async drain() {
      while (pendingTransport.size) await Promise.allSettled([...pendingTransport]);
    }
  };
}
