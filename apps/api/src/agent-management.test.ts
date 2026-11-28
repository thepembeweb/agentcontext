import { describe, expect, it, vi } from "vitest";
import type { AgentComposition, ProfileProposal, SkillProposal } from "@agentcontext/domain";
import { KnowledgeAnswerDto } from "@agentcontext/contracts/knowledge-assistant";
import { InvestigationReportDto } from "@agentcontext/contracts/investigation";
import { fixture, owner, workspace } from "./graph-test-fixture";

const question = "Which service handles checkout order processing?";
const incident = { question: "What is the configuration of checkout?" };
const alex = { ...owner, principalId: "user-alex" },
  viewer = { ...owner, principalId: "user-jordan" };
type F = Awaited<ReturnType<typeof fixture>>;
async function proposal(f: F, kind: "knowledge" | "investigator"): Promise<ProfileProposal> {
  const catalog = await f.state.management.catalog(owner, workspace);
  const entry = catalog.archetypes.find((e) => e.definition.id === kind && e.template)!;
  const t = entry.template!;
  const connector = (await f.state.awsConnectors.discover(owner, workspace))[0]!;
  const row = connector.resources.find((r) => r.providerResourceId.endsWith(":checkout"))!;
  const caps = t.requiredTools.flatMap(
    (ref) =>
      catalog.tools.find((v) => v.definition.id === ref.id && v.definition.version === ref.version)!.definition
        .connectorRequirement?.capabilities ?? []
  );
  const composition: AgentComposition = {
    archetype: { id: entry.definition.id, version: entry.definition.version },
    skills: t.defaultSkills,
    tools: t.requiredTools.map((tool) => (kind === "knowledge" ? { tool } : { tool, connectorId: connector.id })),
    modelConfiguration: t.modelConfiguration,
    knowledgeScopes:
      kind === "knowledge"
        ? [{ type: "collection", workspaceId: "workspace-checkout", collectionId: "collection-checkout" }]
        : [],
    connectorBindings:
      kind === "investigator"
        ? [
            {
              connectorId: connector.id,
              requiredCapabilities: caps,
              mode: connector.mode,
              resourceIds: [row.providerResourceId],
              regions: [row.region]
            }
          ]
        : [],
    policyReferences: t.policyReferences,
    executionLimits: t.executionLimits
  };
  return {
    profileId: null,
    expectedVersionId: null,
    expectedRevision: 0,
    name: "Configured " + kind,
    description: "Reviewed configuration",
    composition
  };
}
const privateDraft: SkillProposal = {
  skillId: null,
  expectedVersion: 0,
  scope: "user",
  name: "My review",
  description: "",
  instructions: "Compare the two intervals first.",
  tools: [],
  status: "active"
};

describe("Agent Workspace management", () => {
  it.each(["knowledge", "investigator"] as const)(
    "executes a newly published %s profile through its accepted graph",
    async (kind) => {
      const f = await fixture(
        kind === "knowledge" ? { question, normalEntry: true } : { investigation: incident, normalEntry: true }
      );
      await f.process();
      const p = await proposal(f, kind),
        management = f.state.management;
      expect(await management.validate(owner, workspace, p)).toMatchObject({
        compositionValid: true,
        runtimeAvailable: true,
        connectorReady: true,
        principalEligible: true
      });
      const profile = await management.publish(owner, workspace, p);
      const input = kind === "knowledge" ? { knowledgeQuestion: { question } } : { investigation: incident };
      const execution = await f.state.executionService.create(owner, workspace, { agentProfileId: profile.id, ...input });
      const update = {
        ...p,
        profileId: profile.id,
        expectedVersionId: profile.currentVersionId,
        expectedRevision: 1,
        composition: { ...p.composition, executionLimits: { ...p.composition.executionLimits, maxTotalTokens: 3500 } }
      };
      const results = await Promise.allSettled([
        management.publish(owner, workspace, update),
        management.publish(owner, workspace, update)
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      await f.process();
      const result = await f.state.executionService.getResult(owner, workspace, execution.id);
      if (kind === "knowledge")
        expect(KnowledgeAnswerDto.parse(result)).toMatchObject({ mode: "simulated-graph", status: "answered" });
      else expect(InvestigationReportDto.parse(result).evidence.length).toBeGreaterThan(0);
      const detail = await management.detail(owner, workspace, profile.id);
      expect(detail.versions.map((v) => v.version)).toEqual([2, 1]);
      expect(detail.versions[1]?.configuration?.executionLimits).toEqual(p.composition.executionLimits);
      const next = await f.state.executionService.create(owner, workspace, { agentProfileId: profile.id, ...input });
      expect(next.compositionSnapshot.agentProfileVersionId).toBe(detail.profile.currentVersionId);
      expect(execution.compositionSnapshot.agentProfileVersionId).toBe(profile.currentVersionId);
      const args = {
        expectedRevision: detail.revision,
        expectedVersionId: detail.profile.currentVersionId!,
        status: "disabled" as const
      };
      await management.lifecycle(owner, workspace, profile.id, args);
      await expect(management.lifecycle(owner, workspace, profile.id, { ...args, status: "active" })).rejects.toThrow();
      await expect(f.state.executionService.create(owner, workspace, { agentProfileId: profile.id, ...input })).rejects.toThrow();
      expect((await f.state.executionRepository.findById(execution.id))?.status).toBe("succeeded");
    }
  );
  it("isolates private skills and pins each executor's selection on a shared profile", async () => {
    const f = await fixture({ investigation: incident }),
      m = f.state.management,
      p = await proposal(f, "investigator"),
      profile = await m.publish(alex, workspace, p);
    const mine = await m.saveSkill(owner, workspace, privateDraft),
      other = await m.saveSkill(alex, workspace, { ...privateDraft, instructions: "Inspect initialization evidence." });
    const reference = { id: mine.id, version: mine.version },
      choice = { expectedVersionId: profile.currentVersionId!, expectedRevision: 0, skill: reference };
    expect(JSON.stringify(await m.catalog(alex, workspace))).not.toContain(mine.instructions);
    await expect(m.saveSkill(alex, workspace, { ...privateDraft, skillId: mine.id, expectedVersion: 1 })).rejects.toThrow();
    await expect(m.select(alex, workspace, profile.id, choice)).rejects.toThrow();
    await m.select(owner, workspace, profile.id, choice);
    await m.select(alex, workspace, profile.id, { ...choice, skill: { id: other.id, version: 1 } });
    const version2 = await m.saveSkill(owner, workspace, {
      ...privateDraft,
      skillId: mine.id,
      expectedVersion: 1,
      instructions: "Use a different order."
    });
    expect(version2.version).toBe(2);
    await expect(m.saveSkill(owner, workspace, { ...privateDraft, skillId: mine.id, expectedVersion: 1 })).rejects.toThrow();
    for (const [actor, skill] of [
      [owner, mine],
      [alex, other]
    ] as const) {
      const execution = await f.state.executionService.create(actor, workspace, {
        agentProfileId: profile.id,
        investigation: incident
      });
      expect(execution.compositionSnapshot.skills).toContainEqual({ id: skill.id, version: 1 });
    }
    expect((await m.detail(owner, workspace, profile.id)).versions[0]?.configuration?.skills).toEqual([]);
    await expect(
      m.publish(owner, workspace, {
        ...p,
        name: "Unsafe private sharing",
        composition: { ...p.composition, skills: [reference] }
      })
    ).rejects.toThrow();
    await expect(m.saveSkill(alex, workspace, { ...privateDraft, scope: "organisation" })).rejects.toThrow();
    const audit = JSON.stringify(await f.state.identity.audit.listByOrganisation(owner.organisationId));
    expect(audit).toContain("agent:personal-skill");
    for (const version of [mine, other, version2]) expect(audit).not.toContain(version.instructions);
    await m.saveSkill(owner, workspace, { ...privateDraft, skillId: mine.id, expectedVersion: 2, status: "disabled" });
    await expect(
      f.state.executionService.create(owner, workspace, { agentProfileId: profile.id, investigation: incident })
    ).rejects.toThrow();
    expect(
      (await f.state.executionService.create(alex, workspace, { agentProfileId: profile.id, investigation: incident }))
        .compositionSnapshot.skills
    ).toContainEqual({ id: other.id, version: 1 });
  });
  it("configures an existing draft identity and keeps its first immutable version", async () => {
    const f = await fixture({ question }),
      m = f.state.management;
    const agent = await f.state.agentService.create({
      actor: owner,
      workspaceId: workspace,
      name: "Empty draft",
      archetype: "knowledge"
    });
    expect(await m.detail(owner, workspace, agent.id)).toMatchObject({
      revision: 0,
      profile: { status: "draft", currentVersionId: null },
      versions: []
    });
    const profile = await m.publish(owner, workspace, { ...(await proposal(f, "knowledge")), profileId: agent.id });
    expect(profile.id).toBe(agent.id);
    expect((await m.detail(owner, workspace, agent.id)).versions).toHaveLength(1);
  });
  it("exposes shared organisation skills across workspaces and isolates workspace skills", async () => {
    const f = await fixture({ question }),
      m = f.state.management,
      admin = { ...owner, principalId: "user-olivia" };
    await f.state.workspaces.addMember(owner, workspace, "olivia@example.test", "owner");
    const shared = await m.saveSkill(admin, workspace, { ...privateDraft, scope: "organisation" });
    const local = await m.saveSkill(owner, workspace, { ...privateDraft, scope: "workspace" });
    const catalog = await m.catalog(owner, "workspace-cloud");
    expect(catalog.skills.some((s) => s.definition.id === shared.id)).toBe(true);
    expect(catalog.skills.some((s) => s.definition.id === local.id)).toBe(false);
  });
  it("rejects an expired Independent session at commit and retains the prior version", async () => {
    const f = await fixture({ independent: true, sessionRemainingMs: 50 }),
      m = f.state.management,
      p = await proposal(f, "investigator");
    const initial = await m.publish(owner, workspace, p);
    const repo = f.state.compositionRepository,
      apply = repo.commitManagement.bind(repo);
    vi.spyOn(repo, "commitManagement").mockImplementationOnce((write) => {
      f.advance(50);
      return apply(write);
    });
    const next = { ...p, profileId: initial.id, expectedVersionId: initial.currentVersionId, expectedRevision: 1 };
    await expect(m.publish(owner, workspace, next)).rejects.toThrow();
    const detail = await m.detail(owner, workspace, initial.id);
    expect(detail.versions).toHaveLength(1);
    expect(detail.versions[0]?.configuration).toBeNull();
    expect(detail.readiness.connectorReady).toBe(false);
    await expect(m.publish(owner, workspace, next)).rejects.toThrow();
  });
  it("redacts and rejects an earlier document binding after a document-specific deny", async () => {
    const f = await fixture({ question }),
      m = f.state.management,
      p = await proposal(f, "knowledge");
    const chosen = (await m.bindings(owner, workspace)).find(
      (o) => o.scope.type === "document" && o.scope.workspaceId === "workspace-checkout" && o.searchable
    )?.scope;
    if (chosen?.type !== "document") throw new Error("Expected a searchable document");
    p.composition = { ...p.composition, knowledgeScopes: [chosen] };
    const initial = await m.publish(owner, workspace, p);
    const repo = f.state.compositionRepository,
      apply = repo.commitManagement.bind(repo);
    vi.spyOn(repo, "commitManagement").mockImplementationOnce(async (write) => {
      await f.state.resourceGrants.add({ ...owner, principalId: "user-maya" }, chosen.workspaceId, {
        subjectType: "user",
        subjectId: owner.principalId,
        resourceType: "knowledge-document",
        resourceId: chosen.documentId,
        actions: ["knowledge:read"],
        effect: "deny",
        expiresAt: null
      });
      return apply(write);
    });
    const update = { ...p, profileId: initial.id, expectedRevision: 1, expectedVersionId: initial.currentVersionId };
    await expect(m.publish(owner, workspace, update)).rejects.toThrow();
    await expect(m.publish(owner, workspace, update)).rejects.toThrow();
    expect((await m.detail(owner, workspace, initial.id)).versions).toMatchObject([{ version: 1, configuration: null }]);
  });
  it("reports registration, prevents viewer mutation and scopes discovery by current IAM", async () => {
    const f = await fixture({ question }),
      m = f.state.management,
      p = await proposal(f, "knowledge");
    const catalog = await m.catalog(viewer, workspace);
    expect(catalog.mayCreate).toBe(false);
    expect(
      catalog.archetypes
        .filter((e) => e.template)
        .map((e) => e.template!.name)
        .sort()
    ).toEqual(["Knowledge Assistant", "Lambda Insights"]);
    expect(catalog.tools.filter((t) => t.registered)).toHaveLength(8);
    expect(catalog.tools.some((t) => !t.registered)).toBe(true);
    await expect(m.bindings(viewer, workspace)).rejects.toThrow();
    await expect(m.publish(viewer, workspace, p)).rejects.toThrow();
    await expect(m.saveSkill(viewer, workspace, privateDraft)).rejects.toThrow();
    await expect(m.catalog(owner, "workspace-checkout")).rejects.toThrow();
    expect(await m.bindings(alex, workspace)).toEqual([]);
    const result = await m.validate(alex, workspace, p);
    expect(result.issues).toContainEqual(expect.objectContaining({ path: ["knowledgeScopes"] }));
    await expect(m.publish(alex, workspace, p)).rejects.toThrow();
  });
  it.each(["model", "scope", "registration", "skill", "limit", "required tool", "output schema"] as const)(
    "rejects invalid %s without publishing a profile",
    async (fault) => {
      const f = await fixture({ question }),
        p = await proposal(f, "knowledge"),
        c = p.composition;
      const change =
        fault === "model"
          ? { modelConfiguration: { ...c.modelConfiguration, modelId: "unsupported" } }
          : fault === "scope"
            ? { knowledgeScopes: Array.from({ length: 17 }, (_, n) => ({ type: "workspace", workspaceId: "guess-" + n })) }
            : fault === "registration"
              ? { tools: [...c.tools, { tool: { id: "clarify", version: 1 } }] }
              : fault === "skill"
                ? { skills: [{ id: "missing", version: 1 }] }
                : fault === "limit"
                  ? { executionLimits: { ...c.executionLimits, maxDurationMs: -1 } }
                  : fault === "required tool"
                    ? { tools: c.tools.slice(0, 1) }
                    : {
                        modelConfiguration: {
                          ...c.modelConfiguration,
                          outputSchema: { id: "schema-monitoring-summary", version: 1 }
                        }
                      };
      await expect(f.state.management.publish(owner, workspace, { ...p, composition: { ...c, ...change } })).rejects.toThrow();
      expect((await f.state.agentService.list(workspace, owner)).some((a) => a.name === p.name)).toBe(false);
    }
  );
  it.each([
    "deny",
    "expired grant",
    "share",
    "disabled",
    "knowledge",
    "registry",
    "skill unavailable",
    "reset",
    "audit",
    "ordinal"
  ] as const)("fences %s before the management write", async (fault) => {
    const f = await fixture({ question }),
      m = f.state.management;
    const p = await proposal(f, fault === "knowledge" || fault === "skill unavailable" ? "knowledge" : "investigator");
    let skill: Awaited<ReturnType<typeof m.saveSkill>> | undefined;
    if (fault === "skill unavailable") {
      skill = await m.saveSkill(owner, workspace, { ...privateDraft, scope: "workspace" });
      p.composition = { ...p.composition, skills: [{ id: skill.id, version: 1 }] };
    }
    const actor = fault === "expired grant" ? viewer : owner;
    const initial = await m.publish(owner, workspace, p);
    if (fault === "expired grant")
      await f.state.resourceGrants.add(owner, workspace, {
        subjectType: "user",
        subjectId: viewer.principalId,
        resourceType: "agent",
        resourceId: initial.id,
        actions: ["agent:update"],
        effect: "allow",
        expiresAt: "2026-01-01T00:00:00.050Z"
      });
    const update = {
      ...p,
      name: "Should not persist",
      expectedVersionId: initial.currentVersionId,
      profileId: initial.id,
      expectedRevision: 1
    };
    const repo = f.state.compositionRepository,
      apply = repo.commitManagement.bind(repo);
    vi.spyOn(repo, "commitManagement").mockImplementationOnce(async (write) => {
      if (fault === "expired grant") f.advance(50);
      if (fault === "deny")
        await f.state.resourceGrants.add(owner, workspace, {
          subjectType: "user",
          subjectId: owner.principalId,
          resourceType: "agent",
          resourceId: initial.id,
          actions: ["agent:update"],
          effect: "deny",
          expiresAt: null
        });
      if (fault === "knowledge")
        await f.state.resourceGrants.add({ ...owner, principalId: "user-maya" }, "workspace-checkout", {
          subjectType: "user",
          subjectId: owner.principalId,
          resourceType: "knowledge-collection",
          resourceId: "collection-checkout",
          actions: ["knowledge:read"],
          effect: "deny",
          expiresAt: null
        });
      if (fault === "registry") repo.setToolStatus(p.composition.tools[0]!.tool, "disabled");
      if (skill)
        await m.saveSkill(owner, workspace, {
          ...privateDraft,
          scope: "workspace",
          skillId: skill.id,
          expectedVersion: 1,
          status: "disabled"
        });
      if (fault === "share" || fault === "disabled") {
        const admin = { ...owner, principalId: "user-olivia" },
          id = p.composition.connectorBindings[0]!.connectorId;
        const config = await f.state.awsConnectors.inspect(admin, null, id);
        if (fault === "share")
          await f.state.awsConnectors.share(admin, id, {
            workspaceId: workspace,
            status: "revoked",
            expectedRevision: config.shares[0]!.revision
          });
        else
          await f.state.awsConnectors.operate(admin, null, id, { operation: "disable", expectedRevision: config.accessRevision });
      }
      if (fault === "reset") await f.runtime.reset();
      if (fault === "audit") return apply({ ...write, audit: { ...write.audit, id: "" } });
      if (fault === "ordinal" && write.change.kind === "profile" && write.change.version)
        return apply({
          ...write,
          change: { ...write.change, version: { ...write.change.version, version: Number.MAX_SAFE_INTEGER + 1 } }
        });
      return apply(write);
    });
    await expect(m.publish(actor, workspace, update)).rejects.toThrow();
    expect(repo.history(initial.id)).toHaveLength(1);
    expect((await repo.findProfile(workspace, initial.id))?.name).toBe(p.name);
  });
});
