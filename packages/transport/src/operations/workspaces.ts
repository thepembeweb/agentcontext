import { apiContract } from "@agentcontext/contracts";
import type { AuthenticationService, WorkspaceService } from "@agentcontext/application";
import type { Handler } from "../index";
import { actor, invalid, parseBody } from "../validation";

export function workspaceOperations(service: () => Promise<WorkspaceService>, authentication: () => Promise<AuthenticationService>) {
  return {
    updateWorkspacePublicationPolicy: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.updateWorkspacePublicationPolicy.pathParams.safeParse(request.params);
      const body = apiContract.updateWorkspacePublicationPolicy.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).updatePublicationPolicy(user, params.data.id, body.data) } };
    },
    listWorkspaces: async (request) => ({
      status: 200, body: { data: await (await service()).list(await actor(request, await authentication(), false)) }
    }),
    createWorkspace: async (request) => {
      const user = await actor(request, await authentication(), true);
      const body = apiContract.createWorkspace.body.safeParse(parseBody(request.body));
      if (!body.success) return invalid();
      return { status: 201, body: { data: await (await service()).create(user, body.data) } };
    },
    getWorkspace: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.getWorkspace.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).get(user, params.data.id) } };
    },
    updateWorkspace: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.updateWorkspace.pathParams.safeParse(request.params);
      const body = apiContract.updateWorkspace.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).update(user, params.data.id, body.data) } };
    },
    archiveWorkspace: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.archiveWorkspace.pathParams.safeParse(request.params);
      if (!params.success || !apiContract.archiveWorkspace.body.safeParse(parseBody(request.body)).success) return invalid();
      return { status: 200, body: { data: await (await service()).archive(user, params.data.id) } };
    },
    listMembers: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.listMembers.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).listMembers(user, params.data.id) } };
    },
    addMember: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.addMember.pathParams.safeParse(request.params);
      const body = apiContract.addMember.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 201, body: { data: await (await service()).addMember(user, params.data.id, body.data.email, body.data.role) } };
    },
    updateMember: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.updateMember.pathParams.safeParse(request.params);
      const body = apiContract.updateMember.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      await (await service()).changeMemberRole(user, params.data.id, params.data.memberId, body.data.role);
      return { status: 204, body: null };
    },
    removeMember: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.removeMember.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      await (await service()).removeMember(user, params.data.id, params.data.memberId);
      return { status: 204, body: null };
    }
  } satisfies Record<
    "listWorkspaces" | "createWorkspace" | "getWorkspace" | "updateWorkspace" | "archiveWorkspace" |
    "listMembers" | "addMember" | "updateMember" | "removeMember" | "updateWorkspacePublicationPolicy", Handler
  >;
}
