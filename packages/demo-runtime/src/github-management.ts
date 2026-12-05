import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "@agentcontext/application";
import type { GitHubManagement, GitHubManagementCommand, GitHubManagementOutcome, GitHubManagementScope,
  GitHubManagedStatus } from "@agentcontext/contracts";
import { defaultConnectorRestrictions, permitsCredential } from "@agentcontext/domain";
import type { AuthorisationService, Clock, IdGenerator, OrganisationRepository, WorkspaceDirectory } from "@agentcontext/ports";

const fixtureRepositories = ["checkout", "runbooks"].map((name, index) => ({
  id: 60 + index, name, fullName: "fixture-org/" + name, owner: "fixture-org",
  visibility: "private" as const, archived: false, defaultBranch: "main"
}));
const fixtureInstallation = 30;
const unavailable = () => new PlatformNotFoundError("GitHub setup unavailable");
const stale = () => new PlatformConflictError("GitHub setup or scope changed. Reload and retry.");

interface Setup {
  view: GitHubManagedStatus;
  owner: string;
  operation: string;
  callback?: { state: string; sessionId: string; principalId: string; expiresAt: number };
}

export function fixtureGitHubManagement(deps: {
  clock: Clock; ids: IdGenerator; iam: AuthorisationService; workspaces: WorkspaceDirectory; organisations: OrganisationRepository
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
    const result = (entry: Setup): GitHubManagementOutcome => ({ kind: "status", setup: structuredClone(entry.view) });
    function advance(entry: Setup, changes: Partial<GitHubManagedStatus>) {
      entry.view = { ...entry.view, ...changes, setupRevision: entry.view.setupRevision + 1, updatedAt: stamp() };
    }
    function exact(view: GitHubManagedStatus, revision: Pick<GitHubManagedStatus, "setupRevision" | "accessRevision">) {
      if (view.setupRevision !== revision.setupRevision || view.accessRevision !== revision.accessRevision) throw stale();
    }
    async function operate(scope: GitHubManagementScope, id: string, command: GitHubManagementCommand): Promise<GitHubManagementOutcome> {
      const entry = await get(scope, id);
      const view = entry.view;
      if ("setupRevision" in command) exact(view, command);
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
          return { kind: "discovery", result: { repositories: command.page === 1 ? fixtureRepositories : [],
            page: command.page, next: null, complete: true } };
        case "select":
          live();
          requireProgress("selecting", "verified_inactive", "reverification_required");
          if (command.repositoryIds.some(id => !fixtureRepositories.some(repo => repo.id === id)) || view.shares.length) throw stale();
          advance(entry, { selected: [...command.repositoryIds].sort(), accessRevision: view.accessRevision + 1,
            progress: "selecting", verifiedAt: null });
          break;
        case "verify":
          live();
          requireProgress("selecting");
          if (!view.selected.length) throw stale();
          advance(entry, { progress: "verified_inactive", verifiedAt: stamp() });
          break;
        case "enroll": {
          live();
          requireProgress("verified_inactive", "enrolled", "activated");
          const workspace = await deps.workspaces.findById(command.workspaceId);
          if (entry.view !== view || !workspace || workspace.organisationId !== actor.organisationId || workspace.status !== "active" ||
            workspace.connectorAccessMode !== (managed ? "managed" : "independent") || (!managed && scope.workspaceId !== workspace.id)) throw unavailable();
          const prior = view.shares.find(share => share.workspaceId === workspace.id);
          if (command.repositoryIds.some(id => !view.selected.includes(id)) || (!managed && command.repositoryIds.length !== view.selected.length)) throw stale();
          const matches = (ids: number[]) => ids.length === command.repositoryIds.length && ids.every(id => command.repositoryIds.includes(id));
          if (prior) {
            if (prior.status !== "active" || !matches(prior.repositoryIds)) throw stale();
            break;
          }
          if (view.progress === "enrolled") throw stale();
          entry.view = { ...view, progress: view.progress === "activated" ? "activated" : "enrolled", shares: [...view.shares,
            { workspaceId: workspace.id, repositoryIds: [...command.repositoryIds].sort(), status: "active", revision: 1 }] };
          break;
        }
        case "activate":
          live();
          requireProgress("enrolled", "activated");
          if (!view.shares.some(share => share.workspaceId === command.workspaceId && share.status === "active")) throw unavailable();
          if (view.progress === "enrolled") entry.view = { ...view, progress: "activated", credentialRevision: 1 };
          break;
        case "restrict": {
          requireProgress("activated", "enrolled");
          const share = view.shares.find(share => share.workspaceId === command.workspaceId);
          if (!share || command.repositoryIds.some(id => !share.repositoryIds.includes(id))) throw stale();
          const unchanged = command.repositoryIds.length === share.repositoryIds.length;
          if (share.revision === command.expectedRevision + 1 && unchanged) break;
          if (share.revision !== command.expectedRevision || share.status !== "active") throw stale();
          if (!unchanged) entry.view = { ...view, shares: view.shares.map(item => item === share ? { ...share,
            revision: share.revision + 1, repositoryIds: command.repositoryIds, status: command.repositoryIds.length ? "active" : "revoked" } : item) };
          break;
        }
        case "abandon":
          if (view.shares.length) throw stale();
          if (view.progress !== "disabled") advance(entry, { progress: "disabled", accessRevision: view.accessRevision + 1 });
          break;
        case "revoke":
          if (view.progress === "disabled" && view.credentialRevision === command.credentialRevision + 1) break;
          requireProgress("enrolled", "activated");
          if (view.credentialRevision !== command.credentialRevision ||
            !view.shares.some(share => share.workspaceId === command.workspaceId)) throw stale();
          entry.view = { ...view, progress: "disabled", credentialRevision: command.credentialRevision + 1 };
          break;
        case "cleanup":
        case "release":
          requireProgress("disabled");
          if (view.credentialRevision !== command.credentialRevision) throw stale();
          if (command.operation === "release" && managed && view.shares.some(share => share.status === "active")) {
            advance(entry, { accessRevision: view.accessRevision + 1, shares: view.shares.map(share => ({ ...share,
              status: "revoked", revision: share.revision + 1, repositoryIds: [] })) });
          }
          break;
        case "retire": requireProgress("disabled"); break;
      }
      return result(entry);
    }
    return {
      async list({ after, ...scope }) {
        await requireScope(scope);
        const matched = [...setups.values()].filter(entry => inScope(entry, scope) && (!after || entry.view.id > after))
          .sort((a, b) => a.view.id < b.view.id ? -1 : 1);
        const page = matched.slice(0, 25);
        return { setups: page.map(entry => structuredClone(entry.view)), next: matched.length > 25 ? page.at(-1)!.view.id : null };
      },
      async create(scope, input) {
        const org = await requireScope(scope);
        const { workspaceId } = scope;
        if (!!workspaceId !== (input.authentication === "github-fine-grained-token")) throw unavailable();
        const expiresAt = input.authentication === "github-fine-grained-token" ? input.expiresAt : null;
        const prior = [...setups.values()].find(entry => entry.operation === input.operationId && inScope(entry, scope));
        if (prior) {
          if (prior.view.expiresAt !== expiresAt || prior.view.authentication !== input.authentication) throw stale();
          return structuredClone(prior.view);
        }
        if (!workspaceId && [...setups.values()].some(entry => inScope(entry, scope) &&
          (entry.view.progress !== "disabled" || entry.view.shares.some(share => share.status === "active")))) throw stale();
        if (expiresAt !== null && (expiresAt <= now() || expiresAt - now() >
          (org.connectorPolicy.restrictions ?? defaultConnectorRestrictions).maxPersonalLifetimeMs)) throw new PlatformInvalidInputError("Choose an expiry within organisation policy");
        const id = deps.ids.next("github-setup");
        const view: GitHubManagedStatus = { id, authentication: input.authentication, installationId: null, selected: [],
          ownership: workspaceId ? { type: "workspace", organisationId: actor.organisationId, workspaceId } :
            { type: "organisation", organisationId: actor.organisationId },
          setupRevision: 1, accessRevision: 1, progress: "awaiting_material", createdAt: stamp(), updatedAt: stamp(),
          expiresAt, verifiedAt: null, credentialRevision: null, shares: [] };
        setups.set(id, { view, owner: actor.principalId, operation: input.operationId });
        return structuredClone(view);
      },
      async inspect(scope, id) { return structuredClone((await get(scope, id)).view); },
      operate,
      async submitPat(workspaceId, id, { token, ...revision }) {
        const entry = await get({ workspaceId }, id);
        exact(entry.view, revision);
        if (entry.view.progress !== "awaiting_material" || entry.view.expiresAt === null || entry.view.expiresAt <= now()) throw stale();
        if (token !== "github_pat_" + "fixture".repeat(5)) throw new PlatformInvalidInputError("Use the synthetic token in this environment");
        advance(entry, { progress: "selecting", credentialRevision: 0 });
        return structuredClone(entry.view);
      }
    };
  };
}
