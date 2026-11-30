import type { AgentContextApiClient } from "@agentcontext/api-client";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];

export function governancePages(workspace: Workspace | undefined, orgOwner: boolean) {
  const permissions = workspace?.access.permissions;
  const agent = workspace?.type === "agent" && workspace.status === "active" && workspace.access.canAccessResources;
  return {
    "Agent Evals": !!agent && !!permissions?.includes("permission:manage"),
    "Trace Explorer": !!agent && !!permissions?.includes("agent:read"),
    "Tool Policies": !!agent && !!permissions?.includes("permission:manage"),
    "Approval Inbox": !!agent && !!permissions?.includes("workspace:read"),
    "Audit logs": orgOwner || !!permissions?.includes("audit:read")
  };
}
