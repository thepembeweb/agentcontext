import { jiraCreate, jiraProjectId, jiraTaskAckSchema, type ToolPermissionPolicy } from "@agentcontext/domain";
import type { CompositionSeed } from "@agentcontext/adapters-mock";
import { jiraConnectorId } from "@agentcontext/adapters-mock/execution";
import { JiraCreateInputDto, JiraEffectDto } from "@agentcontext/contracts/jira-write";
import type { ExecutableTool } from "@agentcontext/ports/execution";

export const jiraProfile = "agent-checkout-follow-up";
export const jiraOutput = jiraTaskAckSchema;
export const jiraRegistration: ExecutableTool = {
  ...jiraCreate, capabilities: ["external-write"],
  accepts: args => JiraCreateInputDto.safeParse(args).success,
  resource: args => ({ kind: "single", target: { id: jiraProjectId(JiraCreateInputDto.parse(args).projectKey) } }),
  rawOutput: JiraEffectDto, project: value => ({ issue: JiraEffectDto.parse(value).issue, reconciled: false })
};

export function jiraSeed(base: CompositionSeed): CompositionSeed {
  const source = base.versions[0]!;
  const { createdAt, createdBy } = source, common = { createdAt, createdBy, status: "active" as const };
  const tool = {
    ...common, ...jiraCreate.tool, name: "Create synthetic Jira Task", description: "Create one reviewed Task in a shared project.",
    connectorRequirement: { providerId: "jira", capabilities: [jiraCreate.capability] }, capabilities: ["external-write" as const],
    inputSchema: jiraCreate.inputSchema, outputSchema: jiraCreate.outputSchema, sideEffect: jiraCreate.effect, maxAttempts: 1, timeoutMs: 10000
  };
  const profile = {
    ...base.profiles[0]!, id: jiraProfile, currentVersionId: jiraProfile + "-v1", name: "Checkout follow-up",
    description: "Propose one synthetic Jira Task for independent review."
  };
  const version = {
    ...source, id: profile.currentVersionId, agentProfileId: profile.id, version: 1, archetype: { id: "workflow", version: 1 },
    skills: [], knowledgeScopes: [], modelConfiguration: { ...source.modelConfiguration, outputSchema: jiraOutput },
    tools: [{ tool: jiraCreate.tool, connectorId: jiraConnectorId }], connectorBindings: [{
      connectorId: jiraConnectorId, mode: "managed" as const,
      requiredCapabilities: [jiraCreate.capability], resourceIds: [jiraProjectId("CHECKOUT")]
    }]
  };
  return {
    ...base, tools: [...base.tools, tool], schemas: [...base.schemas, jiraCreate.inputSchema, jiraCreate.outputSchema, jiraOutput],
    profiles: [...base.profiles, profile], versions: [...base.versions, version]
  };
}
export const jiraReviewPolicy = {
  name: "Independent review of checkout Tasks", agentProfileId: jiraProfile, status: "active", expiresAt: null,
  subject: { kind: "members" }, tool: { kind: "exact", ...jiraCreate.tool }, effect: "approval-required",
  scope: { kind: "jira-project", connectorId: jiraConnectorId, projectKey: "CHECKOUT", capability: jiraCreate.capability },
  approval: { minimumRole: "owner", lifetimeMs: 300000 }
} satisfies Pick<ToolPermissionPolicy,
  "name" | "agentProfileId" | "status" | "expiresAt" | "subject" | "tool" | "effect" | "scope" | "approval">;
