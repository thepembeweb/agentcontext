import type { InMemoryPlatformStore } from "@agentcontext/adapters-mock";
import type { GitHubManagedStatus } from "@agentcontext/contracts";
import type { Connector, ConnectorResource, ConnectorTarget, ConnectorWorkspaceShare } from "@agentcontext/domain";

export const fixtureRepositories = ["checkout", "runbooks"].map((name, index) => ({
  id: 60 + index, name, fullName: "fixture-org/" + name, owner: "fixture-org",
  visibility: "private" as const, archived: false, defaultBranch: "main"
}));
export type OperationalGitHub = ReturnType<InMemoryPlatformStore["fixtureGitHubProjection"]>;
type WorkspaceScope = GitHubManagedStatus["shares"][number];

export function fixtureProjection(view: GitHubManagedStatus, owner: string, updatedAt = view.updatedAt) {
  const { id, ownership } = view;
  const connector: Connector = { id, ...(ownership.type === "workspace" ? { ownership, workspaceId: ownership.workspaceId } : { ownership, workspaceId: null }),
    provider: "github", status: view.progress === "activated" ? "active" : "disabled",
    name: "GitHub " + id, configuration: { accountLabel: "fixture-org" }, credentialReference: null,
    createdBy: owner, createdAt: view.createdAt, updatedAt };
  const installation = { id: id + ":installation", connectorId: id, providerInstallationId: String(view.installationId ?? id) };
  const allowed = ownership.type === "organisation" ? view.verifiedRepositoryIds : view.shares
    .find(share => share.workspaceId === ownership.workspaceId && share.status === "active")?.repositoryIds ?? [];
  const resources: ConnectorResource[] = fixtureRepositories.filter(repo => allowed.includes(repo.id) &&
    view.verifiedRepositoryIds.includes(repo.id)).map(repo => ({
    id: id + ":repository:" + repo.id, connectorId: id, installationId: installation.id,
    providerResourceId: String(repo.id), kind: "repository", name: repo.fullName, capabilities: ["read"]
  }));
  const shares: ConnectorWorkspaceShare[] = ownership.type === "organisation" ? view.shares.map(share => ({
    id: id + ":share:" + share.workspaceId, organisationId: ownership.organisationId, connectorId: id, workspaceId: share.workspaceId,
    status: share.status === "active" && view.progress === "activated" ? "active" : "revoked",
    revision: share.shareRevision ?? share.revision, capabilities: ["read"],
    resourceIds: resources.filter(resource => share.repositoryIds.includes(Number(resource.providerResourceId))).map(resource => resource.id)
  })) : [];
  return { connector, installation, resources, shares, expiresAt: view.expiresAt };
}

type Projection = ReturnType<typeof fixtureProjection>;
const sameSet = <T extends string | number>(a: readonly T[], b: readonly T[]) =>
  a.length === b.length && new Set(a).size === a.length && new Set(b).size === b.length && a.every(id => b.includes(id));

function exactResources(actual: readonly ConnectorResource[], expected: readonly ConnectorResource[]) {
  return sameSet(actual.map(item => item.id), expected.map(item => item.id)) && expected.every(row => {
    const resource = actual.find(item => item.id === row.id);
    return resource?.connectorId === row.connectorId && resource.installationId === row.installationId &&
      resource.providerResourceId === row.providerResourceId && resource.kind === "repository" &&
      sameSet(resource.capabilities, row.capabilities);
  });
}

function exactShare(actual: ConnectorWorkspaceShare | undefined, expected: ConnectorWorkspaceShare) {
  return actual?.id === expected.id && actual.organisationId === expected.organisationId && actual.workspaceId === expected.workspaceId &&
    actual.connectorId === expected.connectorId && actual.revision === expected.revision && actual.status === expected.status &&
    sameSet(actual.capabilities, expected.capabilities) && sameSet(actual.resourceIds, expected.resourceIds);
}

export function exactConnector(actual: OperationalGitHub, expected: Projection) {
  const connector = actual.connector, target = expected.connector;
  const [installation] = actual.installations;
  return actual.registered && connector?.id === target.id && connector.provider === "github" &&
    connector.ownership.organisationId === target.ownership.organisationId && connector.ownership.type === target.ownership.type &&
    connector.workspaceId === target.workspaceId && (connector.ownership.type !== "workspace" ||
      connector.ownership.workspaceId === target.workspaceId) && connector.createdBy === target.createdBy &&
    connector.createdAt === target.createdAt && connector.credentialReference === null && connector.status === target.status &&
    actual.expiresAt === expected.expiresAt && actual.installations.length === 1 && installation?.id === expected.installation.id &&
    installation.connectorId === target.id && installation.providerInstallationId === expected.installation.providerInstallationId;
}

export function exactInventory(actual: OperationalGitHub, expected: Projection) {
  return exactResources(actual.resources, expected.resources);
}

export function exactProjection(actual: OperationalGitHub, expected: Projection, projected: boolean) {
  if (!projected) return !actual.registered && !actual.connector && !actual.installations.length && !actual.resources.length &&
    !actual.shares.length && actual.expiresAt === null;
  return exactConnector(actual, expected) && exactInventory(actual, expected) &&
    sameSet(actual.shares.map(share => share.id), expected.shares.map(share => share.id)) &&
    expected.shares.every(share => exactShare(actual.shares.find(item => item.id === share.id), share));
}

export function exactWorkspaceScope(actual: OperationalGitHub, expected: Projection, scope: WorkspaceScope) {
  const share = expected.shares.find(item => item.workspaceId === scope.workspaceId);
  if (!share) return expected.connector.workspaceId === scope.workspaceId && exactResources(actual.resources, expected.resources) &&
    sameSet(scope.repositoryIds, expected.resources.map(item => Number(item.providerResourceId)));
  const rows = actual.shares.filter(item => item.workspaceId === scope.workspaceId);
  const resources = actual.resources.filter(item => rows[0]?.resourceIds.includes(item.id));
  const expectedResources = expected.resources.filter(item => share.resourceIds.includes(item.id));
  return rows.length === 1 && exactShare(rows[0], share) && exactResources(resources, expectedResources) &&
    sameSet(scope.repositoryIds, expectedResources.map(item => Number(item.providerResourceId)));
}

export function exactTargets(repositoryIds: readonly number[], targets: readonly ConnectorTarget[]) {
  return targets.every(target => target.region === null && target.capability === "read") &&
    sameSet(targets.map(target => target.providerResourceId), repositoryIds.map(String));
}
