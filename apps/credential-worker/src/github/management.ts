import { PersistenceError } from "@agentcontext/adapters-mongodb";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError } from "@agentcontext/application";
import type { GitHubManagement, GitHubManagedStatus, GitHubManagementCommand } from "@agentcontext/contracts";
import { SecretFailure } from "@agentcontext/credential-management";
import type { ApiErrorType } from "@agentcontext/contracts";
import type { Clock } from "@agentcontext/ports";
import type { composeGitHubCredentialWorkload } from "./onboarding";
import { GitHubFailure } from "./transport";

type Workload = Awaited<ReturnType<typeof composeGitHubCredentialWorkload>>;
type Enrollment = {
  workspaceId?: string;
  workload: Workload;
  app?: { slug: string; fixtureInstallationId?: number };
};

export class GitHubManagementHttpError extends Error {
  constructor(readonly status: number, readonly code: ApiErrorType["code"], message: string) { super(message); }
}

const unavailable = () => new PlatformNotFoundError("GitHub setup or approved enrollment is unavailable");

function sanitized(error: unknown): never {
  if (error instanceof PersistenceError) {
    if (error.code === "not_found") throw unavailable();
    if (["conflict", "duplicate", "write_conflict", "unknown_outcome"].includes(error.code)) {
      throw new PlatformConflictError(error.code === "unknown_outcome" ? "Outcome unknown. Reload the setup before retrying." : "GitHub setup or scope changed. Reload before retrying.");
    }
  }
  if (error instanceof SecretFailure) {
    if (error.code === "access-denied") throw unavailable();
    if (error.code === "conflict" || error.code === "unknown-outcome") {
      throw new PlatformConflictError("Reload the setup and check its current status before retrying.");
    }
    if (error.code === "invalid-request") throw new PlatformInvalidInputError("Invalid GitHub setup request");
    throw new GitHubManagementHttpError(503, "INTERNAL", "The selected credential provider is unavailable");
  }
  if (error instanceof GitHubFailure) {
    switch (error.code) {
      case "invalid-credential": throw new PlatformInvalidInputError("GitHub rejected the credential");
      case "insufficient-permissions": throw new PlatformConflictError("GitHub did not confirm the required private repository access. Check permissions and any pending organisation approval.");
      case "installation-inaccessible": throw new PlatformConflictError("The approved GitHub App installation is inaccessible");
      case "installation-suspended": throw new PlatformConflictError("The approved GitHub App installation is suspended");
      case "repository-inaccessible": throw new PlatformConflictError("GitHub could not verify the approved repository and owner");
      case "rate-limited": throw new GitHubManagementHttpError(429, "TOO_MANY_REQUESTS", "GitHub rate limited the operation");
      case "response-limit": throw new PlatformConflictError("GitHub discovery reached its page limit. Select from verified coverage.");
      case "authority-denied": throw unavailable();
      default: throw new GitHubManagementHttpError(503, "INTERNAL", "GitHub verification is unavailable");
    }
  }
  throw error;
}

const status = (setup: GitHubManagedStatus) => ({ kind: "status" as const, setup });
const version = (id: string, { setupRevision, accessRevision }: Pick<GitHubManagedStatus, "setupRevision" | "accessRevision">) =>
  ({ id, setupRevision, accessRevision });

/** The registry comes from protected configuration. A workspace ID never supplies provider identity. */
export function githubManagementContext(enrollments: readonly Enrollment[], clock: Clock, acceptance?: {
  run<T>(workspaceId: string | undefined,operation: GitHubManagementCommand["operation"] | "inspect" | "create" | "submit-pat",
    work: () => Promise<T>): Promise<T>;
}) {
  const registry = new Map(enrollments.map(entry => [entry.workspaceId, entry]));
  if (registry.size !== enrollments.length || enrollments.some(entry => entry.workspaceId === undefined !== (entry.app !== undefined) ||
    (entry.app && (!/^[a-z\d-]{1,100}$/u.test(entry.app.slug) ||
      entry.workload.fixtureManagementEnabled !== (entry.app.fixtureInstallationId !== undefined))))) throw new SecretFailure("invalid-configuration");

  return async (request: { sessionToken: string | null; csrfToken: string | null }, write: boolean): Promise<{ service: GitHubManagement }> => {
    const readProof = { sessionToken: request.sessionToken ?? "" };
    const proof = { ...readProof, csrfToken: request.csrfToken ?? "" };
    const resolve = (workspaceId?: string) => {
      const entry = registry.get(workspaceId);
      if (!entry) throw unavailable();
      if (!entry.workload.fixtureManagementEnabled && (!entry.workload.controlledManagementEnabled || !acceptance)) {
        throw new GitHubManagementHttpError(503, "INTERNAL", "Controlled GitHub acceptance is inactive");
      }
      return entry;
    };
    const run = <T>(workspaceId: string | undefined,operation: Parameters<NonNullable<typeof acceptance>["run"]>[1],work: () => Promise<T>) =>
      acceptance ? acceptance.run(workspaceId,operation,work) : work();
    const mutations = (workspaceId?: string) => {
      if (!write) throw unavailable();
      return resolve(workspaceId).workload.managementWrite(proof);
    };
    async function operate(workspaceId: string | undefined, id: string, command: GitHubManagementCommand) {
      const service = await mutations(workspaceId);
      const read = () => service.inspectManagement(id);
      switch (command.operation) {
        case "prepare-replacement": {
          const candidate = await service.prepareReplacement({ ...version(id,command),operationId: command.operationId,expiresAt: command.expiresAt });
          return status(await service.inspectManagement(candidate.id));
        }
        case "admit-app":
          if (!resolve(workspaceId).app) throw unavailable();
          await service.submit(version(id, command));
          break;
        case "reconcile": await service.reconcile(version(id, command)); break;
        case "begin-installation": {
          const app = resolve(workspaceId).app;
          if (!app) throw unavailable();
          const { state } = await service.beginCallback(version(id, command));
          const setup = await read();
          return app.fixtureInstallationId !== undefined ?
            { kind: "fixture-installation" as const,state,installationId: app.fixtureInstallationId,setup } :
            { kind: "installation" as const,url: "https://github.com/apps/"+app.slug+"/installations/new?state="+state,setup };
        }
        case "complete-installation":
          await service.acceptCallback({ id, state: command.state, installationId: command.installationId });
          break;
        case "discover": {
          const result = await service.discover(version(id, command), command.page);
          return { kind: "discovery" as const, result: { page: command.page, next: result.nextPage,
            complete: result.nextPage === null, repositories: result.repositories
              .filter(repo => repo.visibility === "private" && !repo.disabled)
              .map(({ id, name, fullName, owner, archived, defaultBranch, updatedAt }) =>
                ({ id, name, fullName, owner, archived, defaultBranch, visibility: "private" as const, ...(updatedAt && { updatedAt }) })) } };
        }
        case "select": await service.select({ ...version(id, command), repositoryIds: command.repositoryIds }); break;
        case "verify": await service.verify(version(id, command)); break;
        case "enroll":
          await service.enrollWorkspace({ ...version(id, command), workspaceId: command.workspaceId, repositoryIds: command.repositoryIds });
          break;
        case "restrict":
          await service.restrictWorkspace({ id, workspaceId: command.workspaceId, expectedRevision: command.expectedRevision,
            repositoryIds: command.repositoryIds });
          break;
        case "activate": {
          const candidate = await service.initialManagementCandidate(version(id, command), command.workspaceId);
          const control = { deadline: clock.now().getTime() + 30_000 };
          await service.verifyCandidate(candidate, control);
          await service.activateCandidate(candidate, control);
          break;
        }
        case "abandon": await service.abandon(version(id, command)); break;
        case "retire": await service.retire(version(id, command)); break;
        case "revoke":
        case "cleanup": {
          const input = { id, workspaceId: command.workspaceId, operationId: "github-revoke-" + id };
          const current = await read();
          if (current.setupRevision !== command.setupRevision || current.accessRevision !== command.accessRevision) {
            throw new PlatformConflictError("GitHub setup changed. Reload before retrying.");
          }
          if (command.operation === "revoke") await service.revokeCredential(input,command.credentialRevision);
          else await service.cleanupCredential(input,command.credentialRevision);
          break;
        }
        case "release":
          await service.releaseManagedInstallation({ ...version(id, command), credentialRevision: command.credentialRevision });
          break;
      }
      return status(await read());
    }
    return { service: {
      list: ({ workspaceId, after }) => run(workspaceId,"inspect",async () =>
        (await resolve(workspaceId).workload.managementRead(readProof)).list(after)).catch(sanitized),
      inspect: ({ workspaceId }, id) => run(workspaceId,"inspect",async () =>
        (await resolve(workspaceId).workload.managementRead(readProof)).inspect(id)).catch(sanitized),
      async create({ workspaceId }, input) {
        try {
          return await run(workspaceId,"create",async () => {
            const service = await mutations(workspaceId);
            return service.inspectManagement((await service.create(input)).id);
          });
        } catch (error) { return sanitized(error); }
      },
      operate: ({ workspaceId }, id, command) => run(workspaceId,command.operation,() => operate(workspaceId,id,command)).catch(sanitized),
      async submitPat(workspaceId, id, { token, ...revision }) {
        try {
          return await run(workspaceId,"submit-pat",async () => {
            const service = await mutations(workspaceId);
            await service.submit(version(id, revision), { authentication: "github-fine-grained-token", token });
            return service.inspectManagement(id);
          });
        } catch (error) { return sanitized(error); }
      }
    } };
  };
}
