import { describe, expect, it } from "vitest";
import {
  AgentCompositionDto, AgentProfileDto, AgentProfileVersionDto, ArchetypeDefinitionDto, CompositionSnapshotDto,
  ConnectorBindingDto, ModelConfigurationDto, RequestedExecutionLimitsDto, ToolDefinitionDto, VersionedReferenceDto
} from "./agent-composition";
import { AgentDto, CreateAgentInput } from "./index";

const ref = { id: "schema-test", version: 1 };
const metadata = { ...ref, name: "Test definition", description: "", createdBy: "user-test", createdAt: "2026-01-01T00:00:00Z" };
const tool = { ...metadata, status: "active", inputSchema: ref, outputSchema: ref, capabilities: [], timeoutMs: 20, maxAttempts: 1 };
const modelConfiguration = { providerId: "scripted", modelId: "vendor/model", maxOutputTokens: 128 };
const executionLimits = { maxSteps: 12, maxToolInvocations: 4, maxDurationMs: 8_000, maxRetries: 0 };
const composition = {
  archetype: { id: "workflow", version: 1 }, skills: [], tools: [], modelConfiguration,
  knowledgeScopes: [], connectorBindings: [], policyReferences: [], executionLimits
};

describe("agent composition DTOs", () => {
  it("keeps the legacy agent wire format compatible", () => {
    const legacy = { id: "agent", workspaceId: "workspace", name: "Scout", archetype: "scout", status: "active" };
    expect(AgentDto.parse(legacy)).toEqual(legacy);
    expect(CreateAgentInput.parse({ name: "Scout", archetype: "scout" })).toEqual({ name: "Scout", archetype: "scout" });
  });

  it("round-trips a strict version and serialisable snapshot", () => {
    const version = AgentProfileVersionDto.parse({
      ...composition, id: "agent-v1", agentProfileId: "agent", version: 1,
      createdBy: metadata.createdBy, createdAt: metadata.createdAt
    });
    const snapshot = CompositionSnapshotDto.parse({
      ...composition, schemaVersion: 1, organisationId: "org", workspaceId: "workspace",
      agentProfileId: version.agentProfileId, agentProfileVersionId: version.id, agentProfileVersion: version.version, graph: ref
    });
    expect(AgentProfileVersionDto.parse(JSON.parse(JSON.stringify(version)))).toEqual(version);
    expect(CompositionSnapshotDto.parse(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
    expect(CompositionSnapshotDto.safeParse({ ...snapshot, currentPermissions: ["admin"] }).success).toBe(false);
  });

  it("requires a current version for active profiles while allowing uncomposed drafts", () => {
    const profile = { ...metadata, organisationId: "org", workspaceId: "workspace", currentVersionId: null, updatedAt: metadata.createdAt };
    const { version: _version, ...fields } = profile;
    expect(AgentProfileDto.safeParse({ ...fields, status: "draft" }).success).toBe(true);
    expect(AgentProfileDto.safeParse({ ...fields, status: "active" }).success).toBe(false);
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"])("rejects invalid pinned version %s", (version) => {
    expect(VersionedReferenceDto.safeParse({ ...ref, version }).success).toBe(false);
  });

  it("requires the archetype's required capabilities to be supported", () => {
    expect(ArchetypeDefinitionDto.safeParse({
      ...metadata, category: "scout", graph: ref, supportedCapabilities: ["monitoring"], requiredCapabilities: ["external-read"]
    }).success).toBe(false);
  });

  it("provides all RFC side-effect classes and bounds tool retry configuration", () => {
    const writeTool = { ...tool, capabilities: ["external-write"] };
    for (const sideEffect of ["read-only", "provider-idempotent", "reconcilable", "non-idempotent"]) {
      expect(ToolDefinitionDto.safeParse({ ...(sideEffect === "read-only" ? tool : writeTool), sideEffect }).success).toBe(true);
    }
    expect(ToolDefinitionDto.safeParse({ ...writeTool, sideEffect: "non-idempotent", maxAttempts: 2 }).success).toBe(false);
    expect(ToolDefinitionDto.safeParse({ ...tool, sideEffect: "read-only", timeoutMs: 0 }).success).toBe(false);
    expect(ToolDefinitionDto.safeParse({ ...tool, sideEffect: "read-only", inputSchema: () => ({}) }).success).toBe(false);
  });

  it("requires write capabilities and write side-effect classes to agree", () => {
    const readOnlyWrite = ToolDefinitionDto.safeParse({ ...tool, capabilities: ["external-write"], sideEffect: "read-only" });
    expect(readOnlyWrite).toMatchObject({ success: false, error: { issues: [{ path: ["sideEffect"] }] } });
    const undeclaredWrite = ToolDefinitionDto.safeParse({ ...tool, capabilities: ["external-read"], sideEffect: "reconcilable" });
    expect(undeclaredWrite).toMatchObject({ success: false, error: { issues: [{ path: ["capabilities"] }] } });
  });

  it("rejects duplicate identities even if different versions are selected", () => {
    const duplicate = [ref, { ...ref, version: 2 }];
    expect(AgentCompositionDto.safeParse({ ...composition, skills: duplicate }).success).toBe(false);
    expect(AgentCompositionDto.safeParse({ ...composition, tools: duplicate.map((tool) => ({ tool })) }).success).toBe(false);
    const workspace = { type: "workspace", workspaceId: "knowledge" };
    expect(AgentCompositionDto.safeParse({ ...composition, knowledgeScopes: [workspace, workspace] }).success).toBe(false);
    expect(AgentCompositionDto.safeParse({ ...composition, policyReferences: [{ id: "policy" }, { id: "policy" }] }).success).toBe(false);
  });

  it("bounds model parameters, output budgets and execution limits", () => {
    expect(ModelConfigurationDto.safeParse({ ...modelConfiguration, generation: { temperature: Infinity } }).success).toBe(false);
    expect(ModelConfigurationDto.safeParse({ ...modelConfiguration, generation: { topP: 0 } }).success).toBe(false);
    expect(ModelConfigurationDto.safeParse({ ...modelConfiguration, reasoningEffort: "unlimited" }).success).toBe(false);
    expect(RequestedExecutionLimitsDto.safeParse({ ...executionLimits, maxDurationMs: 0, maxRetries: -1 }).success).toBe(false);
    expect(RequestedExecutionLimitsDto.safeParse({ ...executionLimits, maxToolInvocations: 100_000 }).success).toBe(false);
    expect(AgentCompositionDto.safeParse({ ...composition, executionLimits: { ...executionLimits, maxTotalTokens: 1 } }).success).toBe(false);
  });

  it("accepts multiple explicit repositories and rejects wildcards, empty scope, and credential fields", () => {
    const binding = { connectorId: "github-test", mode: "independent", requiredCapabilities: ["read"], resourceIds: ["demo/one", "demo/two"] };
    expect(ConnectorBindingDto.parse(binding)).toEqual(binding);
    for (const resourceIds of [[], ["demo/*"], ["demo/one", "demo/one"]]) {
      expect(ConnectorBindingDto.safeParse({ ...binding, resourceIds }).success).toBe(false);
    }
    for (const field of ["credentialReference", "personalAccessToken", "accessKeyId", "sessionToken", "secret"]) {
      expect(ConnectorBindingDto.safeParse({ ...binding, [field]: "synthetic-rejected" }).success).toBe(false);
      expect(ModelConfigurationDto.safeParse({ ...modelConfiguration, [field]: "synthetic-rejected" }).success).toBe(false);
    }
  });
});
