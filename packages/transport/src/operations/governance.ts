import { apiContract } from "@agentcontext/contracts";
import type { AuthenticationService, GovernanceService, ResourceGrantService, UserService } from "@agentcontext/application";
import type { Handler } from "../index";
import { actor, executionMutationActor, invalid, parseBody, type ActorAuthentication } from "../validation";

export function evaluatePermissionOperation(authenticate: () => Promise<ActorAuthentication>,grants: () => Promise<ResourceGrantService>): Handler {
  return async request => {
    const user = await actor(request,await authenticate(),true);
    const params = apiContract.evaluatePermission.pathParams.safeParse(request.params);
    const body = apiContract.evaluatePermission.body.safeParse(parseBody(request.body));
    if (!params.success || !body.success) return invalid();
    const { userId, resourceType, resourceId, action } = body.data;
    return { status: 200,body: { data: await (await grants()).evaluate(user,params.data.id,userId,resourceType,resourceId,action) } };
  };
}

export function governanceOperations(deps: {
  authentication: () => Promise<AuthenticationService>;
  users: () => Promise<UserService>;
  governance: () => Promise<GovernanceService>;
  grants: () => Promise<ResourceGrantService>;
}) {
  async function auditReader(request: Parameters<Handler>[0]) {
    const auth = await deps.authentication(), { user, current } = await auth.observationSession(request.sessionToken ?? "");
    return { actor: { organisationId: user.organisationId, principalId: user.id, requestId: request.requestId }, session: current, service: await deps.governance() };
  }
  return {
    getOrganisationPublicationPolicy: async (request) => ({
      status: 200, body: { data: await (await deps.governance()).publicationPolicy(await actor(request, await deps.authentication(), false)) }
    }),
    updateOrganisationPublicationPolicy: async (request) => {
      const user = await actor(request, await deps.authentication(), true);
      const body = apiContract.updateOrganisationPublicationPolicy.body.safeParse(parseBody(request.body));
      if (!body.success) return invalid();
      return { status: 200, body: { data: await (await deps.governance()).updatePublicationPolicy(user, body.data) } };
    },
    getOrganisationConnectorPolicy: async request => {
      const { actor: user, session, service } = await auditReader(request);
      return { status: 200, sessionCurrent: session, disclosureCurrent: await service.organisationDisclosure(user, "organisation:connector-policy:manage"),
        body: { data: await service.connectorPolicy(user) } };
    },
    updateOrganisationConnectorPolicy: async (request) => {
      const { actor: user, current } = await executionMutationActor(request, await deps.authentication());
      const body = apiContract.updateOrganisationConnectorPolicy.body.safeParse(parseBody(request.body));
      if (!body.success) return invalid();
      const service = await deps.governance();
      const policy = await service.updateConnectorPolicy(user, body.data, current);
      return { status: 200, sessionCurrent: current, disclosureCurrent: await service.organisationDisclosure(user, "organisation:connector-policy:manage"), body: { data: policy } };
    },
    listUsers: async (request) => ({ status: 200, body: { data: await (await deps.users()).list(await actor(request, await deps.authentication(), false)) } }),
    getUser: async (request) => {
      const user = await actor(request, await deps.authentication(), false);
      const params = apiContract.getUser.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await deps.users()).get(user, params.data.id) } };
    },
    updateUser: async (request) => {
      const user = await actor(request, await deps.authentication(), true);
      const params = apiContract.updateUser.pathParams.safeParse(request.params);
      const body = apiContract.updateUser.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await deps.users()).update(user, params.data.id, {
        ...(body.data.displayName !== undefined ? { displayName: body.data.displayName } : {}),
        ...(body.data.status !== undefined ? { status: body.data.status } : {}),
        ...(body.data.organisationRole !== undefined ? { organisationRole: body.data.organisationRole } : {})
      }) } };
    },
    revokeUserSessions: async (request) => {
      const user = await actor(request, await deps.authentication(), true);
      const params = apiContract.revokeUserSessions.pathParams.safeParse(request.params);
      if (!params.success || !apiContract.revokeUserSessions.body.safeParse(parseBody(request.body)).success) return invalid();
      await (await deps.users()).revokeSessions(user, params.data.id);
      return { status: 204, body: null };
    },
    resetUserCredentials: async (request) => {
      const user = await actor(request, await deps.authentication(), true);
      const params = apiContract.resetUserCredentials.pathParams.safeParse(request.params);
      if (!params.success || !apiContract.resetUserCredentials.body.safeParse(parseBody(request.body)).success) return invalid();
      const temporaryPassword = await (await deps.users()).resetCredentials(user, params.data.id);
      return { status: 200, body: { data: { temporaryPassword } } };
    },
    getPermissions: async (request) => {
      const user = await actor(request, await deps.authentication(), false);
      const params = apiContract.getPermissions.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await deps.governance()).permissions(user, params.data.id) } };
    },
    listResourceGrants: async (request) => {
      const user = await actor(request, await deps.authentication(), false);
      const params = apiContract.listResourceGrants.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await deps.grants()).list(user, params.data.id) } };
    },
    createResourceGrant: async (request) => {
      const user = await actor(request, await deps.authentication(), true);
      const params = apiContract.createResourceGrant.pathParams.safeParse(request.params);
      const body = apiContract.createResourceGrant.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 201, body: { data: await (await deps.grants()).add(user, params.data.id, body.data) } };
    },
    deleteResourceGrant: async (request) => {
      const user = await actor(request, await deps.authentication(), true);
      const params = apiContract.deleteResourceGrant.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      await (await deps.grants()).remove(user, params.data.id, params.data.grantId);
      return { status: 204, body: null };
    },
    evaluatePermission: evaluatePermissionOperation(deps.authentication,deps.grants),
    governanceOverview: async request => {
      const { actor: user, session, service } = await auditReader(request);
      return { status: 200, sessionCurrent: session, disclosureCurrent: await service.organisationDisclosure(user, "organisation:audit:read"),
        body: { data: await service.overview(user) } };
    },
    listAuditEvents: async (request) => {
      const { actor: user, session, service } = await auditReader(request);
      const query = apiContract.listAuditEvents.query.safeParse(request.query);
      if (!query.success) return invalid();
      return { status: 200, sessionCurrent: session, disclosureCurrent: await service.auditDisclosure(user, query.data.workspaceId), body: { data: await service.events(user, {
        offset: query.data.offset, limit: query.data.limit,
        ...(query.data.workspaceId !== undefined ? { workspaceId: query.data.workspaceId } : {}),
        ...(query.data.outcome && { outcome: query.data.outcome }),
        ...(query.data.action !== undefined ? { action: query.data.action } : {}),
        ...(query.data.resourceType !== undefined ? { resourceType: query.data.resourceType } : {}),
        ...(query.data.resourceId !== undefined ? { resourceId: query.data.resourceId } : {})
      }) } };
    },
    getAuditEvent: async (request) => {
      const { actor: user, session, service } = await auditReader(request);
      const params = apiContract.getAuditEvent.pathParams.safeParse(request.params);
      const query = apiContract.getAuditEvent.query.safeParse(request.query);
      if (!params.success || !query.success) return invalid();
      return { status: 200, sessionCurrent: session, disclosureCurrent: await service.auditDisclosure(user, query.data.workspaceId), body: { data: await service.event(user, params.data.id, query.data.workspaceId) } };
    }
  } satisfies Record<
    "listUsers" | "getUser" | "updateUser" | "revokeUserSessions" | "resetUserCredentials" |
    "getPermissions" | "listResourceGrants" | "createResourceGrant" | "deleteResourceGrant" | "evaluatePermission" |
    "governanceOverview" | "listAuditEvents" | "getAuditEvent" | "getOrganisationConnectorPolicy" | "updateOrganisationConnectorPolicy" |
    "getOrganisationPublicationPolicy" | "updateOrganisationPublicationPolicy", Handler
  >;
}
