import type { OrganisationRole, User, UserStatus } from "@agentcontext/domain";
import type { AccountRepository, AuthorisationService, Clock, PasswordHasher, SessionTokenProvider, UserTransactions } from "@agentcontext/ports";
import type { AuditInput, AuditService } from "./audit";
import { PlatformConflictError, PlatformNotFoundError, type RequestActor } from "./workspaces";

export class UserService {
  constructor(private readonly deps: {
    accounts: AccountRepository; authorisation: AuthorisationService; transactions: UserTransactions;
    hasher: PasswordHasher; tokens: SessionTokenProvider; clock: Clock; audit: AuditService;
  }) {}

  async list(actor: RequestActor): Promise<readonly User[]> {
    await this.deps.authorisation.require({ ...actor, action: "organisation:user:read" });
    return this.deps.accounts.listUsersByOrganisation(actor.organisationId);
  }

  async get(actor: RequestActor, id: string): Promise<User> {
    await this.deps.authorisation.require({ ...actor, action: "organisation:user:read" });
    return this.user(actor, id);
  }

  async update(actor: RequestActor, id: string, input: { displayName?: string; status?: UserStatus; organisationRole?: OrganisationRole }): Promise<User> {
    const selfProfile = actor.principalId === id && input.displayName !== undefined &&
      input.status === undefined && input.organisationRole === undefined;
    const revision = await this.deps.authorisation.require({
      ...actor, action: selfProfile ? "organisation:user:self:update" : "organisation:user:manage"
    });
    const previous = await this.user(actor, id);
    const now = this.deps.clock.now();
    const updated = { ...previous, ...input, updatedAt: now.toISOString() };
    const revoke = updated.status !== previous.status || updated.organisationRole !== previous.organisationRole;
    await this.write(previous, updated, null, revoke, now, actor, "user:update", revision);
    return updated;
  }

  async revokeSessions(actor: RequestActor, id: string): Promise<void> {
    const revision = await this.deps.authorisation.require({ ...actor, action: "organisation:user:manage" });
    const previous = await this.user(actor, id);
    const now = this.deps.clock.now();
    await this.write(previous, previous, null, true, now, actor, "session:revoke", revision);
  }

  async resetCredentials(actor: RequestActor, id: string): Promise<string> {
    const revision = await this.deps.authorisation.require({ ...actor, action: "organisation:user:manage" });
    const previous = await this.user(actor, id);
    if (previous.status !== "active" && previous.status !== "invited") throw new PlatformConflictError("Account is not eligible for credential reset");
    const temporaryPassword = (await this.deps.tokens.issue()).token;
    if (temporaryPassword.length < 12 || temporaryPassword.length > 128) throw new Error("Token provider returned an invalid temporary password");
    const passwordHash = await this.deps.hasher.hash(temporaryPassword);
    const now = this.deps.clock.now();
    await this.write(previous, { ...previous, mustChangePassword: true, updatedAt: now.toISOString() }, passwordHash, true,
      now, actor, "password:reset", revision);
    return temporaryPassword;
  }

  private async user(actor: RequestActor, id: string): Promise<User> {
    const account = await this.deps.accounts.findById(id);
    if (!account || account.user.organisationId !== actor.organisationId) throw new PlatformNotFoundError("User not found");
    return account.user;
  }

  private async write(previous: User, updated: User, passwordHash: string | null, revoke: boolean, now: Date,
    actor: RequestActor, action: AuditInput["action"], revision: number): Promise<void> {
    const event = this.deps.audit.createEvent({
      organisationId: actor.organisationId, workspaceId: null, actorId: actor.principalId,
      action, resourceType: "user", resourceId: previous.id, outcome: "success", requestId: actor.requestId,
      metadata: {
        ...(previous.organisationRole !== updated.organisationRole ? {
          previousOrganisationRole: previous.organisationRole, organisationRole: updated.organisationRole
        } : {}),
        ...(previous.status !== updated.status ? { previousStatus: previous.status, status: updated.status } : {})
      }
    });
    const result = await this.deps.transactions.updateUser(previous, updated, passwordHash, revoke, now, event, revision);
    if (result === "not_found") throw new PlatformNotFoundError("User not found");
    if (result === "last_owner") throw new PlatformConflictError("The final active organisation or workspace owner, including a durable organisation owner, cannot be removed");
    if (result !== "updated") throw new PlatformConflictError("User state changed; retry the request");
  }
}
