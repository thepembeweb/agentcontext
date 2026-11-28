import type {
  AgentComposition,
  AgentProfile,
  AgentProfileVersion,
  AgentStatus,
  ArchetypeDefinition,
  AuditEvent,
  ModelCapabilities,
  SkillDefinition,
  ToolDefinition,
  VersionedReference
} from "./index";

export interface ProfileProposal {
  profileId: string | null;
  expectedVersionId: string | null;
  expectedRevision: number;
  name: string;
  description: string;
  composition: AgentComposition;
}
export interface SkillProposal
  extends Pick<SkillDefinition, "name" | "description" | "instructions" | "tools" | "inputSchema" | "outputSchema" | "status"> {
  skillId: string | null;
  expectedVersion: number;
  scope: SkillDefinition["scope"]["type"];
}
export interface AgentTemplate {
  name: string;
  requiredTools: VersionedReference[];
  optionalTools: VersionedReference[];
  defaultSkills: readonly VersionedReference[];
  modelConfiguration: AgentComposition["modelConfiguration"];
  executionLimits: AgentComposition["executionLimits"];
  policyReferences: AgentComposition["policyReferences"];
}
export const showcaseGraphs = {
  investigation: { id: "graph-investigator", version: 2, archetype: "investigator" },
  knowledge: { id: "graph-knowledge", version: 2, archetype: "knowledge" }
} as const;
export interface ManagementCatalog {
  archetypes: readonly ArchetypeDefinition[];
  skills: readonly SkillDefinition[];
  tools: readonly ToolDefinition[];
  models: readonly { providerId: string; modelId: string; capabilities: ModelCapabilities }[];
}
export interface SkillSelection {
  revision: number;
  skill: VersionedReference | null;
}
export type ManagementChange =
  | {
      kind: "profile";
      profile: AgentProfile;
      archetype: import("./index").AgentArchetype;
      version?: AgentProfileVersion;
      expectedVersionId: string | null;
      expectedRevision: number;
      previousStatus: AgentStatus | null;
    }
  | { kind: "skill"; definition: SkillDefinition; expectedVersion: number }
  | {
      kind: "selection";
      profileId: string;
      principalId: string;
      expectedVersionId: string;
      expectedRevision: number;
      skill: VersionedReference | null;
    };
export interface ManagementWrite {
  change: ManagementChange;
  audit: AuditEvent;
  current: () => boolean;
}
