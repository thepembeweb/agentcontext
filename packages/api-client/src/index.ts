import { initClient, type ApiFetcher } from "@ts-rest/core";
import { z } from "zod";
import { apiContract, AgentResponse, AgentsResponse, ApiError, HealthResponse, type Agent, type ApiErrorType, type CreateAgentInputType, type HealthResponseType } from "@agentcontext/contracts";

export interface ApiClientOptions {
  baseUrl?: string;
  principal?: "owner" | "editor" | "viewer";
}

export class AgentContextApiError extends Error {
  constructor(public readonly details: ApiErrorType) {
    super(details.message);
  }
}

const contractFetch: ApiFetcher = async ({ route, path, method, headers, body }) => {
  const response = await fetch(path, { method, headers, ...(body == null ? {} : { body }) });
  const schema = route.responses[response.status];
  if (!(schema instanceof z.ZodType)) throw new Error(`Undeclared or unsupported API response status ${response.status}`);
  const data: unknown = response.status === 204 ? null : await response.json();
  return { status: response.status, body: schema.parse(data), headers: response.headers };
};

export class AgentContextApiClient {
  private readonly client;

  constructor(options: ApiClientOptions = {}) {
    this.client = initClient(apiContract, {
      baseUrl: options.baseUrl ?? "",
      baseHeaders: options.principal ? { "x-demo-principal": options.principal } : {},
      api: contractFetch,
      throwOnUnknownStatus: true
    });
  }

  async health(): Promise<HealthResponseType> {
    const response = await this.client.health();
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return HealthResponse.parse(response.body);
  }

  async listAgents(workspaceId: string): Promise<Agent[]> {
    const response = await this.client.listAgents({ params: { id: workspaceId } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return AgentsResponse.parse(response.body).data;
  }

  async createAgent(workspaceId: string, input: CreateAgentInputType): Promise<Agent> {
    const response = await this.client.createAgent({ params: { id: workspaceId }, body: input });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return AgentResponse.parse(response.body).data;
  }

  async reset(): Promise<void> {
    const response = await this.client.resetDemo({ body: {} });
    if (response.status !== 204) throw new AgentContextApiError(ApiError.parse(response.body));
  }
}
