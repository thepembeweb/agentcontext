import type { AgentComposition, ProfileProposal, SkillProposal } from "@agentcontext/domain";
import { fixture, owner, workspace } from "./graph-test-fixture";

export const question = "Which service handles checkout order processing?";
export const incident = { question: "What is the configuration of checkout?" };
export const alex = { ...owner, principalId: "user-alex" },
  viewer = { ...owner, principalId: "user-jordan" };
export type F = Awaited<ReturnType<typeof fixture>>;
export async function proposal(f: F, kind: "knowledge" | "investigator"): Promise<ProfileProposal> {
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
export const privateDraft: SkillProposal = {
  skillId: null,
  expectedVersion: 0,
  scope: "user",
  name: "My review",
  description: "",
  instructions: "Compare the two intervals first.",
  tools: [],
  status: "active"
};
