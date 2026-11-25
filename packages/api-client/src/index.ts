import { AgentDto, ApiError, HealthResponse, type Agent, type ApiErrorType, type CreateAgentInputType, type HealthResponseType } from "@agentcontext/contracts";

export interface ApiClientOptions {
  baseUrl?: string;
  principal?: "owner" | "editor" | "viewer";
}

export class AgentContextApiError extends Error {
  constructor(public readonly details: ApiErrorType) {
    super(details.message);
  }
}

export class AgentContextApiClient {
  constructor(private readonly options: ApiClientOptions = {}) {}

  async health(): Promise<HealthResponseType> {
    const response = await fetch(`${this.options.baseUrl ?? ""}/api/v1/health`);
    if (!response.ok) throw await this.parseError(response);
    return HealthResponse.parse(await response.json());
  }

  async listAgents(workspaceId: string): Promise<Agent[]> {
    const response = await this.request("GET", `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/agents`);
    if (!response.ok) throw await this.parseError(response);
    const body = await response.json() as { data: unknown[] };
    return body.data.map((agent) => AgentDto.parse(agent));
  }

  async createAgent(workspaceId: string, input: CreateAgentInputType): Promise<Agent> {
    const response = await this.request("POST", `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/agents`, input);
    if (!response.ok) throw await this.parseError(response);
    const body = await response.json() as { data: unknown };
    return AgentDto.parse(body.data);
  }

  async reset(): Promise<void> {
    const response = await this.request("POST", "/api/v1/demo/reset", {});
    if (!response.ok) throw await this.parseError(response);
  }

  private request(method: string, path: string, body?: unknown): Promise<Response> {
    const headers = new Headers({ "x-demo-principal": this.options.principal ?? "owner" });
    if (body !== undefined) headers.set("content-type", "application/json");
    const init: RequestInit = body === undefined
      ? { method, headers }
      : { method, headers, body: JSON.stringify(body) };
    return fetch(`${this.options.baseUrl ?? ""}${path}`, init);
  }

  private async parseError(response: Response): Promise<AgentContextApiError> {
    try {
      const details = ApiError.parse(await response.json());
      return new AgentContextApiError(details);
    } catch {
      return new AgentContextApiError({
        code: "INTERNAL",
        message: `Unexpected API response (${response.status})`,
        requestId: "api-client"
      });
    }
  }
}
