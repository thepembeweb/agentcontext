import type { InMemoryPlatformStore } from "@agentcontext/adapters-mock";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type ConnectorGovernance, type RequestActor } from "@agentcontext/application";
import type { GitHubManagement, GitHubManagementCommand, GitHubManagementOutcome, GitHubManagementScope,
  GitHubManagedStatus } from "@agentcontext/contracts";
import { credentialStatus, defaultConnectorRestrictions, matchesConnectorOwner, permitsCredential } from "@agentcontext/domain";
import type { AuthorisationService, Clock, ConnectorGovernanceDirectory, IdGenerator, OrganisationRepository, WorkspaceDirectory } from "@agentcontext/ports";
import { exactConnector, exactInventory, exactProjection, exactTargets, exactWorkspaceScope, fixtureProjection, fixtureRepositories } from "./github-management-projection";

const fixtureInstallation = 30;
const unavailable = () => new PlatformNotFoundError("GitHub setup unavailable");
const stale = () => new PlatformConflictError("GitHub setup or scope changed. Reload and retry.");

interface Setup {
  view: GitHubManagedStatus;
  owner: string;
  projected: boolean;
  cleanupScheduled: boolean;
  released: boolean;
  operation: string;
  ceiling?: ReadonlyMap<string, readonly number[]>;
  callback?: { state: string; sessionId: string; principalId: string; expiresAt: number };
}

export function fixtureGitHubManagement(deps: {
  platform: InMemoryPlatformStore; clock: Clock; ids: IdGenerator; iam: AuthorisationService; workspaces: WorkspaceDirectory; organisations: OrganisationRepository;
  directory: Pick<ConnectorGovernanceDirectory, "credential" | "revoked">;
  governance: Pick<ConnectorGovernance, "prepare">;
}) {
  const setups = new Map<string, Setup>();
  let callbackSequence = 0;
  return (actor: RequestActor, sessionId: string): GitHubManagement => {
    const now = () => deps.clock.now().getTime();
    const stamp = () => deps.clock.now().toISOString();
    async function requireScope({ workspaceId }: GitHubManagementScope, id?: string) {
      const org = await deps.organisations.findById(actor.organisationId);
      if (!org) throw unavailable();
      if (workspaceId) {
        await deps.iam.require({ ...actor, workspaceId, action: "connector:update",
          independentConnectorUse: true, ...(id && { resource: { workspaceId, type: "connector" as const, id } }) });
        const ws = await deps.workspaces.findById(workspaceId);
        if (!ws || ws.status !== "active" || ws.connectorAccessMode !== "independent" || ws.organisationId !== actor.organisationId) throw unavailable();
      } else await deps.iam.require({ ...actor, action: "organisation:connector:manage" });
      if (!permitsCredential(org.connectorPolicy, "github", workspaceId ? "github-fine-grained-token" : "github-installation", !!workspaceId)) {
        throw unavailable();
      }
      return org;
    }
    function inScope(entry: Setup, { workspaceId }: GitHubManagementScope) {
      const { ownership } = entry.view;
      return ownership.organisationId === actor.organisationId && (ownership.type === "organisation" ? !workspaceId :
        workspaceId === ownership.workspaceId && entry.owner === actor.principalId);
    }
    async function get(scope: GitHubManagementScope, id: string) {
      await requireScope(scope, id);
      const entry = setups.get(id);
      if (!entry || !inScope(entry, scope)) throw unavailable();
      return entry;
    }
    function capture(entry: Setup) {
      const view = entry.view, projected = entry.projected, revision = deps.platform.currentAccessRevision();
      const expected = fixtureProjection(view, entry.owner), actual = deps.platform.fixtureGitHubProjection(view.id);
      const current = () => entry.view === view && entry.projected === projected && deps.platform.currentAccessRevision() === revision;
      const exact = () => current() && exactProjection(deps.platform.fixtureGitHubProjection(view.id), expected, projected);
      return { view, projected, expected, actual, current, exact };
    }
    async function project(entry: Setup, previous: GitHubManagedStatus, view: GitHubManagedStatus, scope: GitHubManagementScope,
      action: "connector:create" | "connector:share:update" | "connector:disable", workspaceId: string | null, relatedCurrent = () => true) {
      const guard = capture(entry);
      if (guard.view !== previous || !guard.exact() || !relatedCurrent()) throw stale();
      const { id } = view;
      const proof = await deps.iam.requireForWrite(scope.workspaceId ?
        { ...actor, workspaceId: scope.workspaceId, action: "connector:update", independentConnectorUse: true,
          resource: { id, workspaceId: scope.workspaceId, type: "connector" } } : { ...actor, action: "organisation:connector:manage" });
      const result = await deps.platform.projectFixtureGitHub({ ...fixtureProjection(view, entry.owner, stamp()),
        audit: { id: deps.ids.next("github-fixture-audit"), actorId: actor.principalId, organisationId: actor.organisationId, workspaceId,
          action, resourceId: id, resourceType: "connector", outcome: "success", requestId: actor.requestId, timestamp: stamp(), metadata: {} }
      }, proof, deps.clock, () => guard.exact() && relatedCurrent() &&
        (action === "connector:disable" || ((!guard.projected || !deps.directory.revoked(id, 1)) &&
          (view.expiresAt === null || view.expiresAt > now()))), () => {
        entry.projected = true;
        entry.view = view;
      });
      if (result === "not_found") throw unavailable();
      if (result !== "created" && result !== "updated") throw stale();
    }
    async function observe(entry: Setup) {
      const guard = capture(entry), { view, expected, actual } = guard;
      const managed = view.ownership.type === "organisation";
      const exactBase = guard.projected && exactConnector(actual, expected);
      const retired = guard.projected && deps.directory.revoked(view.id, 1);
      const org = await deps.organisations.findById(view.ownership.organisationId);
      const allowed = org?.status === "active" && permitsCredential(org.connectorPolicy, "github", view.authentication, !managed);
      const expiresAt = actual.expiresAt ?? view.expiresAt;
      const deadline = Math.min(expiresAt ?? Infinity, managed ? Infinity :
        Date.parse(view.createdAt) + (org?.connectorPolicy.restrictions ?? defaultConnectorRestrictions).maxPersonalLifetimeMs);
      const statusNow = (): GitHubManagedStatus["credentialStatus"] => view.progress === "disabled" || retired ? "revoked" :
        view.progress !== "activated" ? (deadline <= now() ? "expired" : "pending") :
        !exactBase || !allowed ? "unavailable" : deadline <= now() ? "expired" : "active";
      const status = statusNow();
      const inventoryMatches = exactInventory(actual, expected);
      const unexpectedShare = actual.shares.some(share => !view.shares.some(item => item.workspaceId === share.workspaceId));
      const listed = view.shares.slice(0, 100);
      const ceiling = new Map<string, readonly number[]>();
      const shares = await Promise.all(listed.map(async (share): Promise<GitHubManagedStatus["shares"][number]> => {
        const workspace = await deps.workspaces.findById(share.workspaceId);
        const workspaceEligible = workspace?.status === "active" && matchesConnectorOwner(workspace, view.ownership);
        const matchesScope = !guard.projected || (exactBase && inventoryMatches && exactWorkspaceScope(actual, expected, share));
        const consistent = workspaceEligible && matchesScope;
        const wire = actual.shares.find(item => item.workspaceId === share.workspaceId && item.organisationId === view.ownership.organisationId);
        const shareRevision = managed && guard.projected ? wire?.revision ?? null : share.shareRevision;
        if (consistent && share.status === "active" && share.repositoryIds.length) ceiling.set(share.workspaceId, share.repositoryIds);
        if (status === "revoked" || (matchesScope && share.status === "revoked")) {
          return { ...share, shareRevision, status: "revoked", repositoryIds: [], usable: false };
        }
        let usable = false;
        if (consistent && status === "active") {
          const authority = managed ? null : await deps.governance.prepare(actor, share.workspaceId, view.id);
          const credential = managed ? await deps.directory.credential(share.workspaceId, view.id) : authority?.credential;
          usable = !!credential && credential.provider === "github" && credential.connectorId === view.id &&
            credential.ownerId === (managed ? null : entry.owner) && credential.ownership.type === view.ownership.type &&
            credential.authentication === view.authentication && credential.version === 1 &&
            exactTargets(share.repositoryIds, credential.targets) && !!org &&
            credentialStatus(credential, org.connectorPolicy, retired, now()) === "active" &&
            (managed || (!!authority && share.repositoryIds.every(id => authority.validity({
              providerResourceId: String(id), region: null, capability: "read", purpose: "interactive"
            }) !== null)));
        }
        const available = consistent && (!guard.projected || usable);
        return { ...share, shareRevision, status: available ? "active" : "unavailable",
          repositoryIds: available ? share.repositoryIds : [], usable };
      }));
      if (!guard.current() || statusNow() !== status) throw stale();
      const sharesComplete = view.shares.length <= 100 && !unexpectedShare;
      const replacementAvailable = view.progress === "disabled" && sharesComplete && !!ceiling.size &&
        !!allowed && guard.projected && guard.exact() && (managed ? entry.released : entry.cleanupScheduled);
      const data: GitHubManagedStatus = { ...structuredClone(view), expiresAt, credentialStatus: status,
        sharesComplete, shares: structuredClone(shares), replacementAvailable };
      const currentStatus = (expected: GitHubManagedStatus["credentialStatus"]) =>
        guard.exact() && allowed && statusNow() === expected;
      return { data, ceiling, exact: guard.exact, currentStatus };
    }
    async function inspect(entry: Setup): Promise<GitHubManagedStatus> { return (await observe(entry)).data; }

    async function activeFence(entry: Setup, view: GitHubManagedStatus) {
      const observed = await observe(entry);
      if (entry.view !== view || !observed.exact() || observed.data.credentialStatus !== "active" ||
        observed.data.shares.some(share => share.status === "unavailable")) throw stale();
      return () => observed.currentStatus("active");
    }
    async function replacementFence(entry: Setup) {
      if (!entry.ceiling || !entry.view.replacesId) return () => true;
      const predecessor = setups.get(entry.view.replacesId);
      if (!predecessor) throw stale();
      const observed = await observe(predecessor);
      if (!observed.data.replacementAvailable || observed.ceiling.size !== entry.ceiling.size ||
        [...entry.ceiling].some(([id, ids]) => {
          const actual = observed.ceiling.get(id);
          return !actual || ids.length !== actual.length || ids.some(repository => !actual.includes(repository));
        })) throw stale();
      return observed.exact;
    }
    const result = async (entry: Setup): Promise<GitHubManagementOutcome> => ({ kind: "status", setup: await inspect(entry) });
    function advance(entry: Setup, changes: Partial<GitHubManagedStatus>) {
      entry.view = { ...entry.view, ...changes, setupRevision: entry.view.setupRevision + 1, updatedAt: stamp() };
    }
    function exact(view: GitHubManagedStatus, revision: Pick<GitHubManagedStatus, "setupRevision" | "accessRevision">) {
      if (view.setupRevision !== revision.setupRevision || view.accessRevision !== revision.accessRevision) throw stale();
    }
    async function operate(scope: GitHubManagementScope, id: string, command: GitHubManagementCommand): Promise<GitHubManagementOutcome> {
      const entry = await get(scope, id);
      const view = entry.view;
      if (command.operation === "prepare-replacement") {
        const prior = [...setups.values()].find(candidate => candidate.operation === command.operationId && inScope(candidate, scope));
        if (prior) {
          if (prior.view.replacesId !== id || prior.view.expiresAt !== command.expiresAt) throw stale();
          return result(prior);
        }
        exact(view, command);
        const observed = await observe(entry);
        if (!observed.data.replacementAvailable || entry.view !== view) throw stale();
        const replacement = await create(scope, command.operationId, view.authentication, command.expiresAt, id, observed.ceiling, () =>
          observed.exact() && ![...setups.values()].some(candidate => candidate.view.replacesId === id && candidate.view.progress !== "disabled"));
        return result(replacement);
      }
      if ("setupRevision" in command) {
        const admitted = command.operation === "admit-app" && view.progress === "awaiting_callback";
        const verified = command.operation === "verify" && view.progress === "verified_inactive";
        if ((admitted || verified) && view.setupRevision === command.setupRevision + 1 && view.accessRevision === command.accessRevision) {
          return result(entry);
        }
        exact(view, command);
      }
      const managed = view.ownership.type === "organisation";
      const requireProgress = (...states: GitHubManagedStatus["progress"][]) => {
        if (!states.includes(view.progress)) throw stale();
      };
      const live = () => {
        if (view.expiresAt !== null && view.expiresAt <= now()) throw new PlatformConflictError("GitHub credential expired");
      };
      switch (command.operation) {
        case "admit-app":
          if (!managed) throw unavailable();
          requireProgress("awaiting_material");
          advance(entry, { progress: "awaiting_callback", credentialRevision: 0 });
          break;
        case "reconcile": requireProgress("awaiting_material"); break;
        case "begin-installation": {
          requireProgress("awaiting_callback");
          const state = (++callbackSequence).toString(16).padStart(64, "0");
          entry.callback = { state, sessionId, principalId: actor.principalId, expiresAt: now() + 600_000 };
          advance(entry, {});
          return { kind: "fixture-installation", setup: structuredClone(entry.view), installationId: fixtureInstallation, state };
        }
        case "complete-installation": {
          const callback = entry.callback;
          if (!callback || callback.state !== command.state || callback.sessionId !== sessionId || callback.principalId !== actor.principalId ||
            callback.expiresAt <= now() || command.installationId !== fixtureInstallation || view.progress === "disabled") throw unavailable();
          if (view.installationId === null) {
            requireProgress("awaiting_callback");
            advance(entry, { progress: "selecting", installationId: fixtureInstallation });
          }
          break;
        }
        case "discover":
          live();
          requireProgress("selecting", "verified_inactive", "reverification_required");
          if (!(await replacementFence(entry))() || entry.view !== view) throw stale();
          return { kind: "discovery", result: { repositories: command.page === 1 ? fixtureRepositories.filter(repo => !entry.ceiling ||
            [...entry.ceiling.values()].some(ids => ids.includes(repo.id))) : [],
            page: command.page, next: null, complete: true } };
        case "select":
          live();
          requireProgress("selecting", "verified_inactive", "reverification_required");
          if (!(await replacementFence(entry))() || entry.view !== view) throw stale();
          if (command.repositoryIds.some(id => !fixtureRepositories.some(repo => repo.id === id) ||
            (entry.ceiling && ![...entry.ceiling.values()].some(ids => ids.includes(id)))) || view.shares.length) throw stale();
          advance(entry, { selected: [...command.repositoryIds].sort(), accessRevision: view.accessRevision + 1,
            progress: "selecting", verifiedAt: null, verifiedRepositoryIds: [] });
          break;
        case "verify":
          live();
          requireProgress("selecting");
          if (!view.selected.length || !(await replacementFence(entry))() || entry.view !== view) throw stale();
          advance(entry, { progress: "verified_inactive", verifiedAt: stamp(), verifiedRepositoryIds: view.selected });
          break;
        case "enroll": {
          live();
          requireProgress("verified_inactive", "enrolled", "activated");
          const retained = await replacementFence(entry);
          const active = entry.projected ? await activeFence(entry, view) : () => true;
          const workspace = await deps.workspaces.findById(command.workspaceId);
          if (entry.view !== view || !retained() || !active() || !workspace || workspace.organisationId !== actor.organisationId || workspace.status !== "active" ||
            workspace.connectorAccessMode !== (managed ? "managed" : "independent") || (!managed && scope.workspaceId !== workspace.id)) throw unavailable();
          const prior = view.shares.find(share => share.workspaceId === workspace.id);
          const allowed = entry.ceiling?.get(workspace.id);
          if (command.repositoryIds.some(id => !view.selected.includes(id) || (entry.ceiling && !allowed?.includes(id))) || (!managed && command.repositoryIds.length !== view.selected.length)) throw stale();
          const matches = (ids: number[]) => ids.length === command.repositoryIds.length && ids.every(id => command.repositoryIds.includes(id));
          if (prior) {
            if (prior.status !== "active" || !matches(prior.repositoryIds)) throw stale();
            break;
          }
          if (view.progress === "enrolled") throw stale();
          const next: GitHubManagedStatus = { ...view, progress: view.progress === "activated" ? "activated" : "enrolled", shares: [...view.shares,
            { workspaceId: workspace.id, repositoryIds: [...command.repositoryIds].sort(), status: "active", revision: 1,
              kind: managed ? "managed-share" : "independent-enrollment", shareRevision: managed ? 1 : null, usable: false }] };
          if (entry.projected) await project(entry, view, next, scope, "connector:share:update", workspace.id, () => retained() && active());
          else entry.view = next;
          break;
        }
        case "activate": {
          live();
          requireProgress("enrolled", "activated");
          if (!view.shares.some(share => share.workspaceId === command.workspaceId && share.status === "active")) throw unavailable();
          if (view.progress === "activated") await activeFence(entry, view);
          else {
            const retained = await replacementFence(entry);
            const observed = await observe(entry);
            if (!observed.data.shares.some(share => share.workspaceId === command.workspaceId && share.status === "active")) throw stale();
            await project(entry, view, { ...view, progress: "activated", credentialRevision: 1 }, scope,
              "connector:create", command.workspaceId, () => retained() && observed.currentStatus("pending"));
          }
          break;
        }
        case "restrict": {
          requireProgress("activated", "enrolled");
          const active = entry.projected ? await activeFence(entry, view) : () => true;
          const share = view.shares.find(share => share.workspaceId === command.workspaceId);
          if (!active() || !share || command.repositoryIds.some(id => !share.repositoryIds.includes(id))) throw stale();
          const unchanged = command.repositoryIds.length === share.repositoryIds.length;
          if (share.revision === command.expectedRevision + 1 && unchanged) break;
          if (share.revision !== command.expectedRevision || share.status !== "active") throw stale();
          if (!unchanged) {
            const next: GitHubManagedStatus = { ...view, shares: view.shares.map(item => item === share ? { ...share,
              revision: share.revision + 1, shareRevision: share.shareRevision === null ? null : share.shareRevision + 1,
              repositoryIds: command.repositoryIds, status: command.repositoryIds.length ? "active" : "revoked" } : item) };
            if (entry.projected) await project(entry, view, next, scope, "connector:share:update", command.workspaceId, active);
            else entry.view = next;
          }
          break;
        }
        case "abandon":
          if (view.shares.length) throw stale();
          if (view.progress !== "disabled") advance(entry, { progress: "disabled", accessRevision: view.accessRevision + 1 });
          break;
        case "revoke": {
          if (view.progress === "disabled" && view.credentialRevision === command.credentialRevision + 1) break;
          requireProgress("enrolled", "activated");
          if (view.credentialRevision !== command.credentialRevision ||
            !view.shares.some(share => share.workspaceId === command.workspaceId)) throw stale();
          const disabled: GitHubManagedStatus = { ...view, progress: "disabled", credentialRevision: command.credentialRevision + 1 };
          if (entry.projected) await project(entry, view, disabled, scope, "connector:disable", command.workspaceId);
          else entry.view = disabled;
          break;
        }
        case "cleanup":
        case "release":
          requireProgress("disabled");
          if (view.credentialRevision !== command.credentialRevision || !capture(entry).exact()) throw stale();
          if (command.operation === "cleanup") entry.cleanupScheduled = true;
          if (command.operation === "release") {
            if (!managed || !entry.cleanupScheduled) throw stale();
            entry.released = true;
          }
          break;
        case "retire": requireProgress("disabled"); break;
      }
      return result(entry);
    }
    async function create(scope: GitHubManagementScope, operation: string, authentication: GitHubManagedStatus["authentication"],
      expiresAt: number | null, replacesId: string | null = null, ceiling?: Setup["ceiling"], current = () => true) {
      const org = await requireScope(scope);
      const { workspaceId } = scope;
      if (!!workspaceId !== (authentication === "github-fine-grained-token") || !!workspaceId !== (expiresAt !== null)) throw unavailable();
      const prior = [...setups.values()].find(entry => entry.operation === operation && inScope(entry, scope));
      if (prior) {
        if (prior.view.expiresAt !== expiresAt || prior.view.authentication !== authentication || prior.view.replacesId !== replacesId) throw stale();
        return prior;
      }
      if (!current() || (!workspaceId && [...setups.values()].some(entry => inScope(entry, scope) &&
        (entry.view.progress !== "disabled" || (entry.projected && (!entry.released || !replacesId)))))) throw stale();
      if (expiresAt !== null && (expiresAt <= now() || expiresAt - now() >
        (org.connectorPolicy.restrictions ?? defaultConnectorRestrictions).maxPersonalLifetimeMs)) throw new PlatformInvalidInputError("Choose an expiry within organisation policy");
      const id = deps.ids.next("github-setup");
      const view: GitHubManagedStatus = { id, authentication, installationId: null, selected: [],
        ownership: workspaceId ? { type: "workspace", organisationId: actor.organisationId, workspaceId } :
          { type: "organisation", organisationId: actor.organisationId },
        setupRevision: 1, accessRevision: 1, progress: "awaiting_material", createdAt: stamp(), updatedAt: stamp(),
        expiresAt, verifiedAt: null, credentialRevision: null, credentialStatus: "pending", verifiedRepositoryIds: [], sharesComplete: true,
        replacesId, replacementAvailable: false, shares: [] };
      const entry: Setup = { view, owner: actor.principalId, operation, projected: false, cleanupScheduled: false, released: false,
        ...(ceiling && { ceiling }) };
      setups.set(id, entry);
      return entry;
    }
    return {
      async list({ after, ...scope }) {
        await requireScope(scope);
        const matched = [...setups.values()].filter(entry => inScope(entry, scope) && (!after || entry.view.id > after))
          .sort((a, b) => a.view.id < b.view.id ? -1 : 1);
        const page = matched.slice(0, 25);
        return { setups: await Promise.all(page.map(inspect)), next: matched.length > 25 ? page.at(-1)!.view.id : null };
      },
      async create(scope, input) {
        return inspect(await create(scope, input.operationId, input.authentication,
          input.authentication === "github-fine-grained-token" ? input.expiresAt : null));
      },
      async inspect(scope, id) { return inspect(await get(scope, id)); },
      operate,
      async submitPat(workspaceId, id, { token, ...revision }) {
        const entry = await get({ workspaceId }, id);
        if (token !== "github_pat_" + "fixture".repeat(5)) throw new PlatformInvalidInputError("Use the synthetic token in this environment");
        const view = entry.view;
        if (view.expiresAt === null || view.expiresAt <= now()) throw stale();
        if (view.progress === "selecting" && view.setupRevision === revision.setupRevision + 1 &&
          view.accessRevision === revision.accessRevision) return inspect(entry);
        exact(view, revision);
        if (view.progress !== "awaiting_material") throw stale();
        advance(entry, { progress: "selecting", credentialRevision: 0 });
        return structuredClone(entry.view);
      }
    };
  };
}
