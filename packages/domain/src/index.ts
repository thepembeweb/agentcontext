export * from "./approval";
export * from "./agent-evaluation";
export * from "./jira-write";
export * from "./tool-policy";
export const AgentArchetypes = ["investigator", "knowledge", "interview", "scout", "workflow"] as const;
export const AgentStatuses = ["draft", "active", "disabled"] as const;
export const DemoPrincipals = ["owner", "editor", "viewer"] as const;

export type AgentArchetype = (typeof AgentArchetypes)[number];
export type AgentStatus = (typeof AgentStatuses)[number];

export interface Agent {
  id: string;
  workspaceId: string;
  name: string;
  archetype: AgentArchetype;
  status: AgentStatus;
}

export type DemoPrincipal = (typeof DemoPrincipals)[number];
export * from "./identity";
export * from "./knowledge";
export * from "./knowledge-resources";
export * from "./connector-scope";
export * from "./connector-governance";
export * from "./connector-management";
export * from "./trigger";
export * from "./scout";
export * from "./aws-connector";
export * from "./aws-setup";
export * from "./agent-composition";
export * from "./agent-management";
export * from "./skill-authoring";
export * from "./agent-template";
export * from "./guardrails";
export * from "./graph-context";
export * from "./model-gateway";
export * from "./lambda-tools";

export * from "./artifact";
export * from "./lambda-scout";
export * from "./scout-reports";
export * from "./agent-task";
export * from "./task-monitoring";
export * from "./knowledge-chunks";
export * from "./production-retrieval";
export * from "./publication-transition";
export * from "./trigger-state";
