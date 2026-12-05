import { defaultConnectorRestrictions, permitsCredential } from "@agentcontext/domain";
import type { Clock } from "@agentcontext/ports";
import type { CredentialPermission } from "./credential-lifecycle";
import { fail } from "./errors";
import { githubSetupBinding, type GitHubSetup, type GitHubAuthorityBinding } from "./github-setup-schema";
import { IamState } from "./iam-state";
import type { Attribution } from "./schema";
import type { TransactionContext } from "./transaction";

/** A finalized activation is durable approval of one configuration. A superseded pin stays historical. */
export async function assertGitHubConfiguration(state: IamState, credentialId: string, activeVersion: string | null, configurationPin: string) {
  const matching = { credentialId,state: "activated","verifiedProjection.github.configurationPin": configurationPin };
  if (activeVersion && await state.one("connector_credential_operations",{ ...matching,"ref.versionId": activeVersion })) return;
  if (await state.one("connector_credential_operations",matching)) fail("conflict");
}

export async function fenceGitHubSetup(tx: TransactionContext, actor: Attribution, setup: GitHubSetup,
  permission: CredentialPermission, clock: Clock, terminal = false, enrolled = false) {
  const state = new IamState(tx, actor.organisationId), binding = githubSetupBinding(setup);
  if (actor.organisationId !== binding.organisationId) fail("not_found");
  const organisation = await state.orgRow();
  if (!organisation || (!terminal && !permitsCredential(organisation.connectorPolicy, "github",
    binding.authentication, binding.workspaceId !== null))) fail("not_found");
  const authority: GitHubAuthorityBinding = { organisationRevision: organisation.revision, workspace: null };
  let deadline: number;
  if (binding.workspaceId === null) {
    const session = await state.session({ id: actor.sessionId, userId: actor.principalId }, clock.now());
    const account = await state.account({ id: actor.principalId });
    if (!account || !session || account.credential.credentialVersion !== session.credentialVersion ||
      !permission.canManageOrganisation?.(account.user, organisation)) fail("not_found");
    await state.fence(authority.organisationRevision);
    deadline = Date.parse(session.expiresAt);
  } else {
    if (binding.workspaceId !== actor.workspaceId || (!terminal && binding.ownerId !== actor.principalId)) fail("not_found");
    deadline = await permission.fence(tx, actor, binding, terminal ? "recover" : "bind");
    const workspace = await state.one("workspace_modes", { workspaceId: actor.workspaceId });
    if (!workspace) fail("not_found");
    authority.workspace = { authorityRevision: workspace.authorityRevision, dependencyRevision: workspace.dependencyRevision };
    if (!terminal) {
      if (workspace.mode !== "independent") fail("not_found");
      if (!enrolled) {
        const restrictions = organisation.connectorPolicy.restrictions ?? defaultConnectorRestrictions;
        deadline = Math.min(deadline, setup.command.expiresAt ?? 0,
          Date.parse(setup.data.createdAt) + restrictions.maxPersonalLifetimeMs);
      }
    }
  }
  if (!(clock.now().getTime() < deadline)) fail("not_found");
  return { deadline, authority };
}
