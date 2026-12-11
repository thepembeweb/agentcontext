import { OffsetTimestampDto } from "@agentcontext/contracts/timestamp";
import { githubRepositoryIds, githubPage as discoveryPage } from "@agentcontext/contracts/github-setup";
import type { ConnectorTarget } from "@agentcontext/domain";
import type { Clock } from "@agentcontext/ports";
import type { IssueInstallationToken } from "./token-cache";
import { z } from "zod";
import { account, appJwt, githubId, validateConnection, type GitHubConnection, type GitHubMaterial } from "./authentication";
import { GitHubFailure, GitHubTransport, requireCurrent, type GitHubFetch, type VerificationAuthority } from "./transport";

const pageSize = 50;
const lastPage = 20;
const selectedIds = githubRepositoryIds.refine(ids => ids.length > 0);


const installation = z.object({
  id: githubId,
  app_id: githubId,
  account,
  target_id: githubId,
  target_type: z.enum(["User", "Organization"]),
  suspended_at: OffsetTimestampDto.nullable(),
  permissions: z.object({ metadata: z.literal("read"), contents: z.enum(["read", "write"]).optional() })
});
const grantedPermissions = z.object({
  metadata: z.literal("read"),
  contents: z.literal("read").optional()
}).strict();
const installationAccess = z.object({
  token: z.string().regex(/^ghs_[A-Za-z0-9_.-]{16,4092}$/u),
  expires_at: OffsetTimestampDto,
  permissions: grantedPermissions
});
const scopedInstallationAccess = installationAccess.extend({
  repositories: z.array(z.object({ id: githubId })).max(64).optional(),
  repository_selection: z.enum(["all","selected"]).optional()
});

export const repository = z.object({
  id: githubId,
  owner: account,
  name: z.string().regex(/^[a-z\d_.-]{1,100}$/iu).refine(name => name !== "." && name !== ".."),
  private: z.boolean().optional(),
  visibility: z.enum(["public", "private", "internal"]),
  default_branch: z.string().min(1).max(1024).refine(ref =>
    [...ref].every(character => character >= " " && character.charCodeAt(0) !== 127)),
  archived: z.boolean(),
  disabled: z.boolean().optional(),
  description: z.string().max(4096).nullable().optional(),
  updated_at: OffsetTimestampDto.optional()
}).refine(repo => repo.visibility !== "private" || repo.private !== false).transform(repo => ({
  id: repo.id,
  owner: repo.owner.login,
  ownerId: repo.owner.id,
  name: repo.name,
  fullName: repo.owner.login + "/" + repo.name,
  visibility: repo.visibility,
  private: repo.private,
  defaultBranch: repo.default_branch,
  archived: repo.archived,
  disabled: repo.disabled,
  description: repo.description,
  updatedAt: repo.updated_at
}));
const repositories = z.array(repository).max(pageSize).refine(rows => new Set(rows.map(row => row.id)).size === rows.length);
const installationRepositories = z.object({ repositories, total_count: z.number().int().nonnegative().safe().optional() });
export const githubContentsProbe = z.array(z.object({ name: z.string().min(1).max(1024) })).max(1);

type Repository = z.infer<typeof repository>;
type AuthenticatedConnection = ReturnType<typeof validateConnection>;
type InstallationAuthentication = Extract<AuthenticatedConnection, { material: { authentication: "github-installation" } }>;
type PatAuthentication = Extract<AuthenticatedConnection, { material: { authentication: "github-fine-grained-token" } }>;

export interface InstallationSession {
  kind: "installation";
  token: string;
  validUntil: number;
}
interface PatSession {
  kind: "pat";
  token: string;
}
type Session = InstallationSession | PatSession;

function isApp(auth: AuthenticatedConnection): auth is InstallationAuthentication {
  return auth.material.authentication === "github-installation";
}

type VerificationIntent = { readonly connection: Readonly<GitHubConnection> } & (
  { readonly operation: "bind-installation" } |
  { readonly operation: "discover-repositories"; readonly page: number } |
  { readonly operation: "verify-repositories"; readonly repositoryIds: readonly number[] }
);

export interface GitHubVerificationAccess {
  readonly signal?: AbortSignal;
  /** Resolve current enrollment authority for this exact configuration and request. */
  assertCurrent(intent: VerificationIntent): Promise<void>;
}

function snapshotAuthority(access: GitHubVerificationAccess, intent: VerificationIntent): VerificationAuthority {
  const budget = AbortSignal.timeout(30_000);
  const cancellation = access.signal;
  const signal = cancellation ? AbortSignal.any([cancellation, budget]) : budget;
  const check = access.assertCurrent.bind(access);
  Object.freeze(intent.connection);
  Object.freeze(intent);
  return { signal, ...(cancellation && { cancellation }), assertCurrent: () => check(intent) };
}

/** Server-only provider observations. Bind authority to a verified enrollment or credential challenge before use. */
export class GitHubVerification {
  private readonly transport: GitHubTransport;

  constructor(send: GitHubFetch, private readonly clock: Clock, reservePhysicalRequest?: () => void,
    private readonly approvedRepositories?: readonly number[]) {
    this.transport = new GitHubTransport(send, clock, reservePhysicalRequest);
  }

  private async appInstallation(auth: InstallationAuthentication, authority: VerificationAuthority) {
    const { configuration, material } = auth;
    const jwt = appJwt(configuration, material.privateKey, this.clock.now().getTime());
    const path = "/app/installations/" + configuration.installationId;
    const { data } = await this.transport.request(installation, { path, token: jwt, missing: "installation-inaccessible" }, authority);
    if (data.id !== configuration.installationId || data.app_id !== configuration.appId ||
      data.account.id !== configuration.accountId || data.target_id !== configuration.accountId) {
      throw new GitHubFailure("installation-inaccessible");
    }
    if (data.suspended_at !== null) throw new GitHubFailure("installation-suspended");
    return data;
  }

  private async installationSession(auth: InstallationAuthentication, authority: VerificationAuthority, ids?: readonly number[],
    contents = !!ids): Promise<InstallationSession> {
    const data = await this.appInstallation(auth, authority);
    if (contents && !data.permissions.contents) throw new GitHubFailure("insufficient-permissions");

    const jwt = appJwt(auth.configuration, auth.material.privateKey, this.clock.now().getTime());
    const result = await this.transport.request(installationAccess, {
      path: "/app/installations/" + data.id + "/access_tokens",
      token: jwt,
      missing: "installation-inaccessible",
      body: {
        ...(ids && { repository_ids: ids }),
        permissions: { metadata: "read", ...(contents && { contents: "read" }) }
      }
    }, authority);
    const validUntil = Date.parse(result.data.expires_at);
    const now = this.clock.now().getTime();
    if (!Number.isFinite(now) || validUntil <= now || validUntil > now + 65 * 60_000) {
      throw new GitHubFailure("malformed-response");
    }
    if (result.data.permissions.contents !== (contents ? "read" : undefined)) throw new GitHubFailure("insufficient-permissions");
    return { kind: "installation", token: result.data.token, validUntil };
  }

  private async patSession(auth: PatAuthentication, authority: VerificationAuthority): Promise<PatSession> {
    const { data } = await this.transport.request(account, {
      path: "/user", token: auth.material.token, missing: "invalid-credential"
    }, authority);
    if (data.id !== auth.configuration.userId) throw new GitHubFailure("invalid-credential");
    return { kind: "pat", token: auth.material.token };
  }

  private async page(session: Session, accountId: number, page: number, authority: VerificationAuthority) {
    const query = { page: String(page), per_page: String(pageSize) };
    const request = { token: session.token, missing: "repository-inaccessible" as const };
    const result = session.kind === "installation"
      ? await this.transport.request(installationRepositories, {
        ...request, path: "/installation/repositories", query, credentialDeadline: session.validUntil
      }, authority).then(({ data, hasNext }) => ({ data: data.repositories, hasNext, total: data.total_count }))
      : await this.transport.request(repositories, {
        ...request, path: "/user/repos", query: { ...query, affiliation: "owner,collaborator,organization_member", sort: "full_name", direction: "asc" }
      }, authority);
    if (page === lastPage && result.hasNext) throw new GitHubFailure("response-limit");
    if (session.kind === "installation" && result.data.some(repo => repo.ownerId !== accountId)) {
      throw new GitHubFailure("installation-inaccessible");
    }
    return {
      repositories: result.data.filter(repo => repo.ownerId === accountId),
      nextPage: result.hasNext ? page + 1 : null,
      total: "total" in result ? result.total : undefined
    };
  }

  async confirmInstallation(connection: GitHubConnection, material: GitHubMaterial, access: GitHubVerificationAccess) {
    const auth = validateConnection(connection, material);
    if (!isApp(auth)) throw new GitHubFailure("invalid-configuration");
    const authority = snapshotAuthority(access, { operation: "bind-installation", connection: auth.configuration });
    await this.appInstallation(auth, authority);
    await requireCurrent(authority);
  }

  async discoverRepositories(connection: GitHubConnection, material: GitHubMaterial, requestedPage: number, access: GitHubVerificationAccess) {
    const parsed = discoveryPage.safeParse(requestedPage);
    if (!parsed.success) throw new GitHubFailure("invalid-configuration");
    const auth = validateConnection(connection, material);
    const authority = snapshotAuthority(access, { operation: "discover-repositories", connection: auth.configuration, page: parsed.data });
    const session = isApp(auth) ? await this.installationSession(auth, authority,this.approvedRepositories,false) :
      await this.patSession(auth, authority);
    const result = await this.page(session, auth.configuration.accountId, parsed.data, authority);
    await requireCurrent(authority);
    return this.approvedRepositories ? { ...result,repositories: result.repositories.filter(repo =>
      this.approvedRepositories!.includes(repo.id)) } : result;
  }

  private async verifyPatRepository(repo: Repository, session: PatSession, authority: VerificationAuthority) {
    const path = "/repos/" + encodeURIComponent(repo.owner) + "/" + encodeURIComponent(repo.name);
    const request = { token: session.token, missing: "repository-inaccessible" as const };
    const requireSame = async () => {
      const { data } = await this.transport.request(repository, { ...request, path }, authority);
      if (data.id !== repo.id || data.ownerId !== repo.ownerId) throw new GitHubFailure("repository-inaccessible");
      if (data.visibility !== "private") throw new GitHubFailure("insufficient-permissions");
    };
    await requireSame();
    await this.transport.request(githubContentsProbe, { ...request, path: path + "/branches", query: { per_page: "1" } }, authority);
    await requireSame();
  }

  async verifyRepositories(connection: GitHubConnection, material: GitHubMaterial, selection: readonly number[],
    access: GitHubVerificationAccess): Promise<ConnectorTarget[]> {
    const parsed = selectedIds.safeParse(selection);
    if (!parsed.success) throw new GitHubFailure("invalid-configuration");
    const ids = Object.freeze(parsed.data);
    if (this.approvedRepositories && ids.some(id => !this.approvedRepositories!.includes(id))) throw new GitHubFailure("authority-denied");
    const needed = new Set(ids);
    const approved: Repository[] = [];
    const auth = validateConnection(connection, material);
    const authority = snapshotAuthority(access, { operation: "verify-repositories", connection: auth.configuration, repositoryIds: ids });
    const session = isApp(auth) ? await this.installationSession(auth, authority, ids) : await this.patSession(auth, authority);
    let page: number | null = 1;
    while (page !== null && needed.size > 0) {
      const result = await this.page(session, auth.configuration.accountId, page, authority);
      for (const repo of result.repositories) {
        if (session.kind === "installation" && !ids.includes(repo.id)) throw new GitHubFailure("insufficient-permissions");
        if (needed.delete(repo.id)) approved.push(repo);
      }
      page = result.nextPage;
    }
    if (needed.size || (session.kind === "installation" && page !== null)) throw new GitHubFailure("repository-inaccessible");
    if (session.kind === "pat") {
      // Public branch reads can succeed with a pending or unselected PAT.
      if (approved.some(repo => repo.visibility !== "private")) throw new GitHubFailure("insufficient-permissions");
      for (const repo of approved) await this.verifyPatRepository(repo, session, authority);
    }
    await requireCurrent(authority);
    return ids.map(id => ({ providerResourceId: String(id), region: null, capability: "read" }));
  }

  /** A single admitted identity observation. The cache receives only the scoped App token. */
  async repositorySession(connection: GitHubConnection, material: GitHubMaterial, id: number, authority: VerificationAuthority,
    acquire: (issue: IssueInstallationToken) => Promise<InstallationSession>, contents: boolean) {
    if (this.approvedRepositories && !this.approvedRepositories.includes(id)) throw new GitHubFailure("authority-denied");
    const auth = validateConnection(connection,material);
    if (isApp(auth)) {
      const installation = await this.appInstallation(auth,authority);
      if (contents && !installation.permissions.contents) throw new GitHubFailure("insufficient-permissions");
      const session = await acquire(async (trackTransport,invalidated) => {
        const acquisition = { ...authority,signal: AbortSignal.any([authority.signal,invalidated]),trackTransport };
        const jwt = appJwt(auth.configuration,auth.material.privateKey,this.clock.now().getTime());
        const { data } = await this.transport.request(scopedInstallationAccess,{
          path: "/app/installations/" + installation.id + "/access_tokens",token: jwt,missing: "installation-inaccessible",
          body: { repository_ids: [id], permissions: { metadata: "read",...(contents && { contents: "read" }) } },unknownIssuance: true
        },acquisition);
        const now = this.clock.now().getTime(), validUntil = Date.parse(data.expires_at);
        if (!Number.isFinite(now) || validUntil <= now || validUntil > now + 3_600_000) throw new GitHubFailure("malformed-response");
        if (data.permissions.contents !== (contents ? "read" : undefined) || data.repository_selection === "all" ||
          (data.repositories && (data.repositories.length !== 1 || data.repositories[0]?.id !== id))) throw new GitHubFailure("insufficient-permissions");
        const token = { kind: "installation",token: data.token,validUntil } as const;
        await this.singleRepository(token,auth.configuration.accountId,id,acquisition);
        await requireCurrent(acquisition);
        return token;
      });
      const observe = () => this.singleRepository(session,auth.configuration.accountId,id,authority);
      return { session,repository: await observe(),observe };
    }
    const session = await this.patSession(auth,authority);
    for (let page: number | null = 1; page !== null;) {
      const result = await this.page(session,auth.configuration.accountId,page,authority);
      const repo = result.repositories.find(row => row.id === id);
      if (repo) {
        if (repo.visibility !== "private") throw new GitHubFailure("insufficient-permissions");
        return { session,repository: repo };
      }
      page = result.nextPage;
    }
    throw new GitHubFailure("repository-inaccessible");
  }

  async checkRepository(connection: GitHubConnection, material: GitHubMaterial, id: number, authority: VerificationAuthority,
    acquire: (issue: IssueInstallationToken) => Promise<InstallationSession>) {
    const { session,repository } = await this.repositorySession(connection,material,id,authority,acquire,true);
    if (session.kind === "pat") await this.verifyPatRepository(repository,session,authority);
  }

  private async singleRepository(session: InstallationSession, accountId: number, id: number, authority: VerificationAuthority) {
    const scope = await this.page(session,accountId,1,authority);
    if (scope.nextPage !== null || (scope.total !== undefined && scope.total !== 1) ||
      scope.repositories.length !== 1 || scope.repositories[0]?.id !== id) throw new GitHubFailure("insufficient-permissions");
    return scope.repositories[0];
  }
}
