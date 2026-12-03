import { apiContract } from "@agentcontext/contracts";
import type { SourceService } from "@agentcontext/application";
import type { Handler } from "../index";
import { type ActorAuthentication, actor, invalid, parseBody } from "../validation";

export function sourceOperations(service: () => Promise<SourceService>, authentication: () => Promise<ActorAuthentication>) {
  return {
    listOrganisationConnectors: async (request) => {
      const user = await actor(request, await authentication(), false);
      return { status: 200, body: { data: await (await service()).listOrganisationConnectors(user) } };
    },
    createOrganisationConnector: async (request) => {
      const user = await actor(request, await authentication(), true);
      const body = apiContract.createOrganisationConnector.body.safeParse(parseBody(request.body));
      if (!body.success) return invalid();
      return { status: 201, body: { data: await (await service()).createOrganisationConnector(user, body.data) } };
    },
    saveOrganisationConnectorShare: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.saveOrganisationConnectorShare.pathParams.safeParse(request.params);
      const body = apiContract.saveOrganisationConnectorShare.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).saveOrganisationShare(user, params.data.connectorId, body.data) } };
    },
    listConnectors: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.listConnectors.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).listConnectors(user, params.data.id) } };
    },
    createConnector: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.createConnector.pathParams.safeParse(request.params);
      const body = apiContract.createConnector.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 201, body: { data: await (await service()).createConnector(user, params.data.id, body.data) } };
    },
    updateConnector: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.updateConnector.pathParams.safeParse(request.params);
      const body = apiContract.updateConnector.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).updateConnector(user, params.data.id, params.data.connectorId, body.data) } };
    },
    disableConnector: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.disableConnector.pathParams.safeParse(request.params);
      if (!params.success || !apiContract.disableConnector.body.safeParse(parseBody(request.body)).success) return invalid();
      return { status: 200, body: { data: await (await service()).updateConnector(user, params.data.id, params.data.connectorId, null) } };
    },
    testConnector: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.testConnector.pathParams.safeParse(request.params);
      if (!params.success || !apiContract.testConnector.body.safeParse(parseBody(request.body)).success) return invalid();
      return { status: 200, body: { data: await (await service()).testConnector(user, params.data.id, params.data.connectorId) } };
    },
    listSources: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.listSources.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).listSources(user, params.data.id) } };
    },
    getSource: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.getSource.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).getSource(user, params.data.id, params.data.sourceId) } };
    },
    createSource: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.createSource.pathParams.safeParse(request.params);
      const body = apiContract.createSource.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 201, body: { data: await (await service()).createSource(user, params.data.id, body.data) } };
    },
    updateSource: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.updateSource.pathParams.safeParse(request.params);
      const body = apiContract.updateSource.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).updateSource(user, params.data.id, params.data.sourceId, body.data) } };
    },
    previewSource: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.previewSource.pathParams.safeParse(request.params);
      const body = apiContract.previewSource.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).previewSource(user, params.data.id, body.data) } };
    },
    syncSource: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.syncSource.pathParams.safeParse(request.params);
      if (!params.success || !apiContract.syncSource.body.safeParse(parseBody(request.body)).success) return invalid();
      return { status: 200, body: { data: await (await service()).syncSource(user, params.data.id, params.data.sourceId) } };
    },
    listSourceSnapshots: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.listSourceSnapshots.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).listSnapshots(user, params.data.id, params.data.sourceId) } };
    }
  } satisfies Record<"listOrganisationConnectors" | "createOrganisationConnector" | "saveOrganisationConnectorShare" |
    "listConnectors" | "createConnector" | "updateConnector" | "disableConnector" | "testConnector" |
    "listSources" | "getSource" | "createSource" | "updateSource" | "previewSource" | "syncSource" | "listSourceSnapshots", Handler>;
}
