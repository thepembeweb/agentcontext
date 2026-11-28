import type { CompositionSeed } from "@agentcontext/adapters-mock";
import { showcaseGraphs, type AgentTemplate, type ArchetypeDefinition, type VersionedReference } from "@agentcontext/domain";
import { investigationSeed, knowledgeSeed } from "./agent-composition";

const lambda = investigationSeed(),
  knowledge = knowledgeSeed();
function union<T extends VersionedReference>(first: readonly T[], second: readonly T[]) {
  return [...new Map([...first, ...second].map((v) => [JSON.stringify([v.id, v.version]), v])).values()];
}
export function withManagementCatalog(seed: CompositionSeed): CompositionSeed {
  return {
    ...seed,
    tools: union(lambda.tools, knowledge.tools),
    skills: union(lambda.skills, knowledge.skills),
    archetypes: union(lambda.archetypes, knowledge.archetypes),
    graphs: union(lambda.graphs, knowledge.graphs),
    schemas: union(lambda.schemas, knowledge.schemas)
  };
}
export function showcaseTemplate(def: ArchetypeDefinition): AgentTemplate | null {
  const kind = Object.entries(showcaseGraphs).find(
    ([, g]) => g.id === def.graph.id && g.version === def.graph.version && g.archetype === def.id
  )?.[0];
  if (!kind) return null;
  const seed = kind === "knowledge" ? knowledge : lambda;
  const version = seed.versions.find((v) => v.archetype.id === def.id && v.archetype.version === def.version);
  if (!version) return null;
  const optional = (tool: VersionedReference) =>
    kind === "investigation" && ["lambda-logs", "search-published"].includes(tool.id);
  const refs = version.tools.map((b) => b.tool);
  return {
    name: kind === "knowledge" ? "Knowledge Assistant" : "Lambda Insights",
    requiredTools: refs.filter((t) => !optional(t)),
    optionalTools: refs.filter(optional),
    defaultSkills: kind === "knowledge" ? version.skills : [],
    modelConfiguration: version.modelConfiguration,
    policyReferences: version.policyReferences,
    executionLimits: version.executionLimits
  };
}
