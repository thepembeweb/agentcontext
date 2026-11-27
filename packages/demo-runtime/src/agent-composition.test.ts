import { describe, expect, it } from "vitest";
import { InMemoryCompositionRepository } from "@agentcontext/adapters-mock";
import { CompositionValidator, type CompositionIssue } from "@agentcontext/application";
import {
  AgentCompositionDto, AgentProfileDto, AgentProfileVersionDto, ArchetypeDefinitionDto, CompositionSnapshotDto,
  ModelCapabilitiesDto, SharedDefinitionScopeDto, SkillDefinitionDto, ToolDefinitionDto, VersionedReferenceDto
} from "@agentcontext/contracts/agent-composition";
import type { AgentComposition, AgentProfileVersion, Workspace } from "@agentcontext/domain";
import type { CompositionConnectorDirectory, PasswordHasher, SessionTokenProvider } from "@agentcontext/ports";
import {
  compositionConnectors, compositionSeed, knowledgeAssistantComposition, lambdaInsightsComposition,
  privateLatencyCompositions
} from "./agent-composition";
import { createDemoRuntime, demoOrganisation, demoWorkspaces } from "./index";

const workspaceId = "workspace-platform";
const profileId = "agent-lambda-investigator";
const actor = { organisationId: demoOrganisation.id, principalId: "user-daniel", requestId: "composition-test" };
const clock = { now: () => new Date("2026-01-02T00:00:00Z") };
const hasher: PasswordHasher = {
  hash: async (value) => `synthetic:${value}`,
  verify: async (value, hash) => hash === `synthetic:${value}`
};
const tokens: SessionTokenProvider = {
  issue: async () => { throw new Error("Composition cases do not create sessions"); },
  hash: hasher.hash,
  verify: hasher.verify
};

type ValidatorOverrides = Partial<ConstructorParameters<typeof CompositionValidator>[0]>;
async function setup(overrides: ValidatorOverrides = {}) {
  const { state } = await createDemoRuntime({ clock, hasher, tokens });
  const repository = overrides.repository ?? new InMemoryCompositionRepository(compositionSeed);
  const validator = new CompositionValidator({
    schema: AgentCompositionDto,
    catalogSchemas: {
      archetype: ArchetypeDefinitionDto, skill: SkillDefinitionDto, tool: ToolDefinitionDto,
      modelCapabilities: ModelCapabilitiesDto, policyScope: SharedDefinitionScopeDto
    },
    repository, organisations: state.identity.organisations,
    workspaces: state.identity.workspaces, knowledge: state.identity.knowledge, connectors: compositionConnectors, ...overrides
  });
  return { repository, validator, state };
}

async function expectIssue(result: Promise<unknown>, code: CompositionIssue["code"], path: CompositionIssue["path"]) {
  await expect(result).rejects.toMatchObject({ issues: expect.arrayContaining([expect.objectContaining({ code, path })]) });
}

describe("composition fixtures and version pinning", () => {
  it("requires knowledge scopes for knowledge tools even when the archetype does not require knowledge", async () => {
    const { validator } = await setup();
    const workflow = { ...knowledgeAssistantComposition, archetype: { id: "workflow", version: 1 } };
    await expect(validator.validate(workflow, workspaceId, actor)).resolves.toEqual(workflow);
    await expectIssue(validator.validate({ ...workflow, knowledgeScopes: [] }, workspaceId, actor),
      "incompatible", ["tools", 0, "tool"]);
  });

  it("rejects contradictory tool metadata from the repository before pinning", async () => {
    const tools = compositionSeed.tools.map((tool) => tool.id === "lambda-list"
      ? { ...tool, capabilities: ["external-read", "external-write"] as const } : tool);
    const { validator } = await setup({ repository: new InMemoryCompositionRepository({ ...compositionSeed, tools }) });
    await expectIssue(validator.pin(profileId, workspaceId, actor), "invalid_input", ["tools", 0, "tool", "sideEffect"]);
  });

  it("rejects a catalog archetype that requires a capability it does not support", async () => {
    const archetypes = compositionSeed.archetypes.map((archetype) => archetype.id === "investigator"
      ? { ...archetype, supportedCapabilities: [] } : archetype);
    const { validator } = await setup({ repository: new InMemoryCompositionRepository({ ...compositionSeed, archetypes }) });
    await expectIssue(validator.pin(profileId, workspaceId, actor), "invalid_input", ["archetype", "requiredCapabilities", 0]);
  });

  it("rejects malformed skills, model capabilities and policy scopes from the catalog", async () => {
    const repository = new InMemoryCompositionRepository({
      ...compositionSeed,
      skills: compositionSeed.skills.map((skill) => ({ ...skill, instructions: " " })),
      models: compositionSeed.models.map((model) => ({ ...model, capabilities: { ...model.capabilities, maxOutputTokens: NaN } })),
      policies: compositionSeed.policies.map(({ id, scope }) => ({
        id, scope: { type: "workspace", organisationId: scope.organisationId, workspaceId: "" }
      }))
    });
    const { validator } = await setup({ repository });
    const result = validator.pin(profileId, workspaceId, actor);
    await expectIssue(result, "missing_reference", ["skills", 0]);
    await expectIssue(result, "invalid_input", ["modelConfiguration", "modelId", "maxOutputTokens"]);
    await expectIssue(result, "invalid_input", ["policyReferences", 0, "workspaceId"]);
  });

  it("provides valid DTOs for the complete synthetic catalog and profile history", () => {
    expect(compositionSeed.archetypes.map(({ category }) => category)).toEqual(["investigator", "knowledge", "interview", "scout", "workflow"]);
    compositionSeed.archetypes.forEach((item) => expect(ArchetypeDefinitionDto.parse(item)).toEqual(item));
    compositionSeed.skills.forEach((item) => expect(SkillDefinitionDto.parse(item)).toEqual(item));
    compositionSeed.tools.forEach((item) => expect(ToolDefinitionDto.parse(item)).toEqual(item));
    compositionSeed.profiles.forEach((item) => expect(AgentProfileDto.parse(item)).toEqual(item));
    compositionSeed.versions.forEach((item) => expect(AgentProfileVersionDto.parse(item)).toEqual(item));
    [...compositionSeed.graphs, ...compositionSeed.schemas].forEach((item) => expect(VersionedReferenceDto.parse(item)).toEqual(item));
  });

  it.each(compositionSeed.profiles.map(({ name, id }) => ({ name, id })))("pins $name deterministically", async ({ id }) => {
    const { validator } = await setup();
    const snapshot = await validator.pin(id, workspaceId, actor);
    expect(snapshot.agentProfileVersionId).toBe(`${id}-v1`);
    expect(snapshot.graph.version).toBe(1);
    expect(await validator.pin(id, workspaceId, actor, snapshot.agentProfileVersionId)).toEqual(snapshot);
    expect(CompositionSnapshotDto.parse(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
  });

  it("appends a consecutive version once under concurrent changes and retains detached history", async () => {
    const { validator, repository } = await setup();
    const original = await validator.pin(profileId, workspaceId, actor);
    const composition = await validator.validate({
      ...lambdaInsightsComposition, skills: [{ id: "investigate-lambda-latency", version: 2 }]
    }, workspaceId, actor);
    const version: AgentProfileVersion = {
      ...composition, id: "candidate-v2", agentProfileId: profileId, version: 2,
      createdBy: actor.principalId, createdAt: clock.now().toISOString()
    };
    const results = await Promise.all([
      repository.appendVersion(version, original.agentProfileVersionId),
      repository.appendVersion({ ...version, id: "other-candidate-v2" }, original.agentProfileVersionId)
    ]);
    expect(results).toEqual(["updated", "conflict"]);
    expect(await repository.findProfileVersion(profileId, "other-candidate-v2")).toBeNull();
    expect(await repository.appendVersion({ ...version, version: 3 }, version.id)).toBe("conflict");
    expect(await repository.appendVersion({ ...version, id: "candidate-v4", version: 4 }, version.id)).toBe("conflict");

    const detached = await repository.findProfileVersion(profileId, version.id);
    expect(detached).toEqual(version);
    if (!detached) throw new Error("Version not found");
    Reflect.set(detached.modelConfiguration, "maxOutputTokens", 2);
    Reflect.set(version.modelConfiguration, "maxOutputTokens", 3);
    const latest = await validator.pin(profileId, workspaceId, actor);
    expect(latest.skills[0]?.version).toBe(2);
    expect(latest.modelConfiguration.maxOutputTokens).toBe(original.modelConfiguration.maxOutputTokens);
    expect(await validator.pin(profileId, workspaceId, actor, original.agentProfileVersionId)).toEqual(original);
  });

  it("fails closed for missing profile, archetype, tool, skill and output schema versions", async () => {
    const { validator } = await setup();
    await expectIssue(validator.pin(profileId, workspaceId, actor, "missing-v9"), "missing_reference", ["agentProfileVersionId"]);
    await expectIssue(validator.validate({ ...lambdaInsightsComposition, archetype: { id: "investigator", version: 9 } }, workspaceId, actor),
      "missing_reference", ["archetype"]);
    await expectIssue(validator.validate({ ...lambdaInsightsComposition, skills: [{ id: "investigate-lambda-latency", version: 9 }] }, workspaceId, actor),
      "missing_reference", ["skills", 0]);
    const [first, ...rest] = lambdaInsightsComposition.tools;
    if (!first) throw new Error("Missing fixture tool");
    await expectIssue(validator.validate({ ...lambdaInsightsComposition, tools: [{ ...first, tool: { ...first.tool, version: 9 } }, ...rest] }, workspaceId, actor),
      "missing_reference", ["tools", 0, "tool"]);
    const modelConfiguration = { ...lambdaInsightsComposition.modelConfiguration, outputSchema: { id: "schema-investigation-findings", version: 9 } };
    await expectIssue(validator.validate({ ...lambdaInsightsComposition, modelConfiguration }, workspaceId, actor),
      "missing_reference", ["modelConfiguration", "outputSchema"]);
  });

  it("requires an exact graph registry identity and rejects incompatible skill and tool versions", async () => {
    const noGraph = new InMemoryCompositionRepository({ ...compositionSeed, graphs: [] });
    const { validator } = await setup({ repository: noGraph });
    await expectIssue(validator.pin(profileId, workspaceId, actor), "missing_reference", ["archetype", "graph"]);
    const { validator: complete } = await setup();
    await expectIssue(complete.validate({ ...lambdaInsightsComposition, tools: lambdaInsightsComposition.tools.slice(1) }, workspaceId, actor),
      "incompatible", ["skills", 0]);
    const repository = new InMemoryCompositionRepository({
      ...compositionSeed, archetypes: compositionSeed.archetypes.map((definition) => definition.id === "investigator" ? {
        ...definition, compatibleSkills: [{ id: "investigate-lambda-latency", version: 2 }], compatibleTools: []
      } : definition)
    });
    const restricted = await setup({ repository });
    const incompatible = restricted.validator.pin(profileId, workspaceId, actor);
    await expectIssue(incompatible, "incompatible", ["skills", 0]);
    await expectIssue(incompatible, "incompatible", ["tools", 0, "tool"]);
  });

  it("preserves disabled profile history while rejecting new pins", async () => {
    const repository = new InMemoryCompositionRepository({
      ...compositionSeed, profiles: compositionSeed.profiles.map((profile) => ({ ...profile, status: "disabled" }))
    });
    const { validator } = await setup({ repository });
    const version = await repository.findProfileVersion(profileId, `${profileId}-v1`);
    expect(version).not.toBeNull();
    await expectIssue(validator.pin(profileId, workspaceId, actor), "missing_reference", ["agentProfileId"]);
    if (!version) throw new Error("Missing history");
    await expect(repository.appendVersion({ ...version, id: "new", version: 2 }, version.id)).resolves.toBe("conflict");
  });

  it("reports structural errors with paths and enforces catalog model and archetype compatibility", async () => {
    const { validator } = await setup();
    await expectIssue(validator.validate({ ...lambdaInsightsComposition, skills: [{ id: "missing", version: 0 }] }, workspaceId, actor),
      "invalid_input", ["skills", 0, "version"]);
    const modelConfiguration = {
      ...lambdaInsightsComposition.modelConfiguration, generation: { temperature: 0.4 }, reasoningEffort: "high", maxOutputTokens: 5_000
    };
    const executionLimits = { ...lambdaInsightsComposition.executionLimits, maxTotalTokens: 6_000 };
    const incompatible = validator.validate({ ...lambdaInsightsComposition, modelConfiguration, executionLimits }, workspaceId, actor);
    await expectIssue(incompatible, "incompatible", ["modelConfiguration", "maxOutputTokens"]);
    await expectIssue(incompatible, "incompatible", ["modelConfiguration", "reasoningEffort"]);
    await expectIssue(incompatible, "incompatible", ["modelConfiguration", "generation", "temperature"]);
    await expectIssue(validator.validate({ ...knowledgeAssistantComposition, knowledgeScopes: [] }, workspaceId, actor), "incompatible", ["archetype"]);
    await expectIssue(validator.validate({ ...lambdaInsightsComposition, archetype: { id: "knowledge", version: 1 } }, workspaceId, actor),
      "incompatible", ["archetype"]);
  });
});

describe("composition security boundaries", () => {
  it("keeps the two private versions isolated and conceals their availability", async () => {
    const { validator } = await setup();
    expect(privateLatencyCompositions).toHaveLength(2);
    for (const { principalId, composition } of privateLatencyCompositions) {
      const owner = { ...actor, principalId };
      await expect(validator.validate(composition, workspaceId, owner)).resolves.toEqual(composition);
      const other = { ...actor, principalId: principalId === "user-daniel" ? "user-alex" : "user-daniel" };
      await expectIssue(validator.validate(composition, workspaceId, other), "missing_reference", ["skills", 0]);
      await expectIssue(validator.validate(composition, "workspace-cloud", owner), "missing_reference", ["skills", 0]);
    }
  });

  it("rejects agent and knowledge references across organisation or workspace boundaries", async () => {
    const { validator, state } = await setup();
    await expectIssue(validator.pin(profileId, workspaceId, { ...actor, organisationId: "another-org" }), "invalid_scope", ["workspaceId"]);
    await expectIssue(validator.pin(profileId, "workspace-cloud", actor), "missing_reference", ["agentProfileId"]);
    await expectIssue(validator.validate(knowledgeAssistantComposition, "workspace-checkout", actor), "invalid_scope", ["workspaceId"]);

    const checkout = await state.identity.workspaces.findById("workspace-checkout");
    if (!checkout) throw new Error("Missing workspace");
    const foreign = await setup({
      workspaces: {
        findById: async (id) => id === checkout.id
          ? { ...checkout, organisationId: "another-org" } : state.identity.workspaces.findById(id)
      }
    });
    await expectIssue(foreign.validator.validate(knowledgeAssistantComposition, workspaceId, actor), "invalid_scope", ["knowledgeScopes", 0]);
    const knowledgeScopes = [{ type: "document", workspaceId: "workspace-engineering", documentId: "document-checkout-architecture" }];
    await expectIssue(validator.validate({ ...lambdaInsightsComposition, knowledgeScopes }, workspaceId, actor), "invalid_scope", ["knowledgeScopes", 0]);

    const repository = new InMemoryCompositionRepository({
      ...compositionSeed, policies: [{ id: "policy-agent-defaults", scope: { type: "workspace", organisationId: actor.organisationId, workspaceId: "workspace-cloud" } }]
    });
    const otherPolicy = await setup({ repository });
    await expectIssue(otherPolicy.validator.validate(knowledgeAssistantComposition, workspaceId, actor), "invalid_scope", ["policyReferences", 0]);
  });

  it("keeps existing explicit denies and knowledge access authoritative after configuration validation", async () => {
    const { validator, state } = await setup();
    const taylor = { ...actor, principalId: "user-taylor" };
    const snapshot = await validator.pin(profileId, workspaceId, taylor);
    expect(snapshot).not.toHaveProperty("permissions");
    expect(await state.authorisation.evaluate({
      ...taylor, action: "agent:read", workspaceId, resource: { id: snapshot.agentProfileId, workspaceId, type: "agent" }
    })).toMatchObject({ allowed: false, reasonCode: "EXPLICIT_DENY" });
    await expect(state.knowledge.getDocument(taylor, "workspace-checkout", "document-checkout-architecture")).rejects.toThrow();
  });

  it.each([
    { mode: "independent" },
    { resourceIds: ["arn:aws:lambda:eu-west-1:000000000000:function:unshared"] },
    { requiredCapabilities: ["cloudwatch:metrics", "lambda:write"] },
    { regions: ["us-east-1"] },
    { regions: undefined }
  ])("rejects an ineligible Managed request %j", async (edits) => {
    const { validator } = await setup();
    const [binding] = lambdaInsightsComposition.connectorBindings;
    if (!binding) throw new Error("Missing fixture binding");
    await expectIssue(validator.validate({ ...lambdaInsightsComposition, connectorBindings: [{ ...binding, ...edits }] }, workspaceId, actor),
      "invalid_scope", ["connectorBindings", 0]);
  });

  it("checks the existing scoped connector directory and denies a revoked Managed share", async () => {
    const { state } = await setup();
    const admin = { ...actor, principalId: "user-olivia" };
    const shared = await state.sources.createOrganisationConnector(admin, { name: "Composition test", provider: "github", configuration: { accountLabel: "" } });
    const [resource] = shared.resources;
    if (!resource) throw new Error("Missing seeded connector resource");
    const shareInput = { workspaceId, resourceIds: [resource.id] };
    const share = await state.sources.saveOrganisationShare(admin, shared.id, { ...shareInput, status: "active", expectedRevision: null });

    const { validator } = await setup({ connectors: state.identity.sources });
    const composition: AgentComposition = {
      ...knowledgeAssistantComposition, connectorBindings: [{
        connectorId: shared.id, mode: "managed", requiredCapabilities: ["read"], resourceIds: [resource.providerResourceId]
      }]
    };
    await expect(validator.validate(composition, workspaceId, actor)).resolves.toEqual(composition);
    await state.sources.saveOrganisationShare(admin, shared.id, { ...shareInput, status: "revoked", expectedRevision: share.revision });
    await expectIssue(validator.validate(composition, workspaceId, actor), "invalid_scope", ["connectorBindings", 0]);
  });

  it("supports eligible resources across multiple regions and rejects an unrepresented region", async () => {
    const useastId = "arn:aws:lambda:us-east-1:000000000000:function:checkout";
    const connectors: CompositionConnectorDirectory = {
      ...compositionConnectors,
      async listSharedResources(workspace, id) {
        const resources = await compositionConnectors.listSharedResources(workspace, id);
        return resources.flatMap((resource) => [resource, { ...resource, providerResourceId: useastId, regions: ["us-east-1"] }]);
      }
    };
    const { validator } = await setup({ connectors });
    const [binding] = lambdaInsightsComposition.connectorBindings;
    if (!binding) throw new Error("Missing fixture binding");
    const regional = { ...binding, resourceIds: [...binding.resourceIds, useastId], regions: ["eu-west-1", "us-east-1"] };
    const composition = { ...lambdaInsightsComposition, connectorBindings: [regional] };
    await expect(validator.validate(composition, workspaceId, actor)).resolves.toEqual(composition);
    await expectIssue(validator.validate({
      ...composition, connectorBindings: [{ ...regional, regions: [...regional.regions, "ap-south-1"] }]
    }, workspaceId, actor), "invalid_scope", ["connectorBindings", 0]);
  });

  it("requires tool connector provider compatibility independently of resource eligibility", async () => {
    const connectors: CompositionConnectorDirectory = {
      ...compositionConnectors,
      async findConnector(workspace, id) {
        const connector = await compositionConnectors.findConnector(workspace, id);
        return connector ? { ...connector, provider: "github" } : null;
      }
    };
    const { validator } = await setup({ connectors });
    await expectIssue(validator.pin(profileId, workspaceId, actor), "incompatible", ["tools", 0, "connectorId"]);
  });

  it("supports direct Independent repository lists within workspace ownership and organisation policy", async () => {
    const platform = demoWorkspaces.find(({ id }) => id === workspaceId);
    if (!platform) throw new Error("Missing workspace");
    const workspace: Workspace = { ...platform, connectorAccessMode: "independent" };
    const connectorId = "connector-independent-github";
    const resourceIds = ["northstar/one", "northstar/two"];
    const connectors: CompositionConnectorDirectory = {
      async findConnector() {
        return { id: connectorId, provider: "github", status: "active",
          ownership: { type: "workspace", organisationId: actor.organisationId, workspaceId } };
      },
      async listSharedResources() { throw new Error("Independent requests must not use a share"); },
      async listConnectorResources() {
        return resourceIds.map((providerResourceId) => ({ connectorId, providerResourceId, capabilities: ["read"] }));
      }
    };
    const directories: ValidatorOverrides = {
      workspaces: { async findById(id) { return id === workspaceId ? workspace : null; } },
      connectors
    };
    const composition: AgentComposition = {
      ...knowledgeAssistantComposition, archetype: { id: "workflow", version: 1 }, tools: [], knowledgeScopes: [],
      connectorBindings: [{ connectorId, mode: "independent", requiredCapabilities: ["read"], resourceIds }]
    };
    const { validator } = await setup(directories);
    await expect(validator.validate(composition, workspaceId, actor)).resolves.toEqual(composition);
    const blocked = await setup({
      ...directories, organisations: { async findById() { return { ...demoOrganisation, connectorPolicy: { allowIndependentConnectors: false } }; } }
    });
    await expectIssue(blocked.validator.validate(composition, workspaceId, actor), "invalid_scope", ["connectorBindings", 0]);

    const wrongOwner = await setup({
      ...directories, connectors: {
        ...connectors,
        async findConnector() {
          return { id: connectorId, provider: "github", status: "active",
            ownership: { type: "workspace", organisationId: actor.organisationId, workspaceId: "workspace-cloud" } };
        }
      }
    });
    await expectIssue(wrongOwner.validator.validate(composition, workspaceId, actor), "invalid_scope", ["connectorBindings", 0]);
  });
});
