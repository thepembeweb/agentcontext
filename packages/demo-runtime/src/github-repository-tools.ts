import {
  githubAgentReads, githubReadCapability, githubReadCatalogue, githubReadEffect, githubReadLimits, githubReadVersion,
  isGitHubRepositoryInvestigation
} from "@agentcontext/contracts/github-reads";
import type { GitHubAgentReadId } from "@agentcontext/contracts/github-reads";
import type { ModelRequest, ProviderModelOutcome, ToolDefinition } from "@agentcontext/domain";
import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";
import type { ExecutableTool, ReadToolAdapter, ToolAdapterRequest } from "@agentcontext/ports/execution";
import { demoOrganisation } from "./fixtures";

const repositoryNames = new Map([[60, "checkout"], [61, "runbooks"]]);

export function githubFixtureSnapshot(repositoryId: number) {
  const name = repositoryNames.get(repositoryId);
  if (!name) return null;
  const commitSha = String(repositoryId).repeat(20);
  const content = repositoryId === 60
    ? "Checkout separates request handling from payment orchestration. It publishes operational events after a successful payment."
    : "The runbooks repository holds service ownership, incident procedures and recovery checks.";
  return { name, commitSha, content, path: "docs/README.md" };
}

function read(id: GitHubAgentReadId, request: ToolAdapterRequest) {
  const { repositoryId } = githubReadCatalogue[id].args.parse(request.arguments);
  const fixture = githubFixtureSnapshot(repositoryId);
  if (!fixture || request.resource.id !== String(repositoryId)) throw new ToolGatewayError("RESOURCE_SCOPE");
  const { name, commitSha, content } = fixture;
  const blobSha = repositoryId === 60 ? "a".repeat(40) : "b".repeat(40);
  const identity = { repositoryId, ownerId: 30, fullName: "fixture-org/" + name };
  const sourceUrl = "https://github.example.test/" + identity.fullName;
  const size = new TextEncoder().encode(content).byteLength;
  const snapshot = { ...identity, requestedRef: String(request.arguments.ref), commitSha };
  const path = request.arguments.path;
  if (id === "github.repository.get") return { ...identity, name, description: "Synthetic repository", defaultBranch: "main",
    visibility: "private", archived: false, disabled: false, updatedAt: request.observedAt, observedAt: request.observedAt, sourceUrl };
  if (id === "github.repository.branches.list") return { ...identity, branches: [{ name: "main", commitSha, protected: true }], complete: true };
  if (snapshot.requestedRef !== "main" && snapshot.requestedRef !== commitSha) throw new ToolGatewayError("RESOURCE_SCOPE");
  if (id === "github.repository.directory.list" && (path === "" || path === "docs")) {
    return { ...snapshot, path, complete: true, entries: path === "" ?
      [{ name: "docs", path: "docs", type: "directory", size: null, blobSha: null }] :
      [{ name: "README.md", path: "docs/README.md", type: "file", size, blobSha }] };
  }
  if (id === "github.repository.file.read" && path === "docs/README.md") {
    return { ...snapshot, path, size, blobSha, contentType: "text", encoding: "utf-8", trust: "untrusted-external",
      content, truncated: false, observedAt: request.observedAt, sourceUrl: sourceUrl + "/blob/" + commitSha + "/" + path };
  }
  throw new ToolGatewayError("RESOURCE_SCOPE");
}

export const githubFixtureTools = githubAgentReads.map(id => {
  const tool = { id, version: githubReadVersion };
  const { args, result } = githubReadCatalogue[id];
  const definition: ToolDefinition = {
    ...tool, status: "active", createdBy: "user-daniel", createdAt: demoOrganisation.createdAt,
    sideEffect: githubReadEffect, timeoutMs: githubReadLimits.actionMs, maxAttempts: 1,
    name: id, description: "Read an explicitly authorized synthetic GitHub repository.",
    inputSchema: { id: id + ".input", version: githubReadVersion }, outputSchema: { id: id + ".output", version: githubReadVersion },
    capabilities: ["external-read"], connectorRequirement: { providerId: "github", capabilities: [githubReadCapability] }
  };
  const entry: ExecutableTool = { tool, inputSchema: definition.inputSchema, outputSchema: definition.outputSchema,
    adapterId: id, provider: "github", capability: githubReadCapability, capabilities: definition.capabilities,
    accepts: input => args.safeParse(input).success, resource: input => ({
      kind: "single", target: { id: String(args.parse(input).repositoryId) }
    }), rawOutput: result, project: value => value };
  const adapter: ReadToolAdapter = { id, capability: githubReadCapability, async prepare(request) {
    return async (_timeout, signal) => {
      signal.throwIfAborted();
      return read(id, request);
    };
  } };
  return { definition, entry, adapter, schemas: [{ reference: definition.inputSchema, schema: args },
    { reference: definition.outputSchema, schema: result }] };
});

export function githubFixtureDecision(request: ModelRequest): ProviderModelOutcome | null {
  const repositoryId = Number(request.composition.connectorBindings[0]?.resourceIds[0]);
  return githubRepositoryDecision(request,repositoryNames.has(repositoryId) ? repositoryId : 0);
}

export function githubRepositoryDecision(request: ModelRequest, repositoryId: number): ProviderModelOutcome | null {
  if (!isGitHubRepositoryInvestigation(request.composition)) return null;
  const failure = { kind: "failure", code: "permanent_provider_failure" } as const;
  const [binding] = request.composition.connectorBindings;
  if (!Number.isSafeInteger(repositoryId) || repositoryId < 1 || request.composition.connectorBindings.length !== 1 ||
      binding?.resourceIds.length !== 1 || binding.resourceIds[0] !== String(repositoryId)) return failure;
  const step = Number(request.modelCallId.split("-")[1]) - 1;
  const observe = (index: number) => {
    const msg = request.messages.find(item => item.role === "tool" && item.toolCallId === "repository-" + index);
    return msg?.role === "tool" ? msg.value : null;
  };
  const branch = githubReadCatalogue["github.repository.branches.list"].result.safeParse(observe(1));
  const ref = branch.success ? branch.data.branches.find(row => row.name === "main")?.commitSha : undefined;
  const id = githubAgentReads[step];
  if (id) {
    if (!request.tools.some(tool => tool.id === id && tool.version === githubReadVersion) || (step > 1 && !ref)) return failure;
    return { kind: "tool-calls", calls: [{ id: "repository-" + step, tool: { id, version: githubReadVersion },
      arguments: { repositoryId, ...(step > 1 && { ref: ref!, path: step === 2 ? "docs" : "docs/README.md" }) } }] };
  }
  const file = githubReadCatalogue["github.repository.file.read"].result.safeParse(observe(3));
  if (!file.success || file.data.repositoryId !== repositoryId || file.data.commitSha !== ref) return failure;
  return { kind: "structured", value: { summary: file.data.content } };
}
