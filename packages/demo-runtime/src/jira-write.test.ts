import { expect, it } from "vitest";
import { jiraCreate, canonicalJson, sha256, type ToolDefinition, type WriteOperationBinding } from "@agentcontext/domain";
import { toolOperationKey } from "@agentcontext/domain/execution";
import { JiraCreateInputDto, JiraEffectDto, JiraToolResultDto } from "@agentcontext/contracts/jira-write";
import { jiraConnectorId, SyntheticJira } from "@agentcontext/adapters-mock/execution";
import { ToolRegistry } from "@agentcontext/application/execution";
import { compositionSeed } from "./agent-composition";
import { jiraSeed, jiraRegistration } from "./jira-task";
import { modelFixtureSchemas } from "./model-gateway";
import type { ProviderWriteAdapter } from "@agentcontext/ports/execution";

const args = { projectKey: "CHECKOUT", summary: "Review latency", description: "Check the synthetic investigation evidence." };
async function operation(id = "first") {
  const invocationId = await sha256(id), argumentHash = await sha256(canonicalJson(args));
  const operationKey = await toolOperationKey(invocationId, jiraCreate.tool, jiraConnectorId, { id: "project-checkout" }, argumentHash);
  return {
    provider: "synthetic-jira", organisationId: "org", workspaceId: "ws", generation: 1, executionId: id, connectorId: jiraConnectorId,
    projectId: "project-checkout", invocationId, operationKey, argumentHash, tool: jiraCreate.tool, approvalId: "approval-" + id, attemptId: invocationId + ":a1"
  } satisfies WriteOperationBinding;
}
const clock = { now: () => new Date("2026-01-01") };
const provider = () => new SyntheticJira({ organisationId: "org", workspaceId: "ws", generation: 1 }, clock, raw => JiraCreateInputDto.parse(raw));
const signal = new AbortController().signal;
it("atomically deduplicates concurrent deliveries and distinguishes separately authorised logical operations", async () => {
  const jira = provider(), b = await operation(), first = await jira.prepareWrite(b, args, signal);
  const responses = await Promise.all([first(100, signal), first(100, signal), first(100, signal)]);
  expect(responses[1]).toEqual(responses[0]); expect(responses[2]).toEqual(responses[0]);
  const next = await operation("second"); expect(next.operationKey).not.toBe(b.operationKey);
  await (await jira.prepareWrite(next, args, signal))(100, signal);
  expect(jira.createdIssues().map(r => r.effect.issue.issueKey)).toEqual(["CHECKOUT-1", "CHECKOUT-2"]);
  expect(jira.counters).toEqual({ entries: 4, creations: 2, replays: 2, lookups: 0 });
  expect(jira.reconcile(b)).toEqual({ status: "confirmed", effect: responses[0] });
  expect(jira.confirms(b, { issueKey: "CHECKOUT-1" })).toBe(false);
  expect(jira.counters.creations).toBe(2);
});

it.each(["summary", "description", "projectKey", "extra", "fingerprint", "attempt", "logical operation", "approval", "connector", "workspace", "organisation", "generation", "tool", "key"] as const)(
  "rejects mismatched %s evidence and cannot create a second issue", async fault => {
    const jira = provider(), b = await operation();
    expect(jira.reconcile(b)).toEqual({ status: "unknown" });
    await (await jira.prepareWrite(b, args, signal))(100, signal);
    const altered: WriteOperationBinding = { ...b }; let payload: Record<string, string> = { ...args };
    switch (fault) {
      case "summary": case "description": payload = { ...args, [fault]: "Another proposed effect" }; break;
      case "projectKey": payload = { ...args, projectKey: "INVENTORY" }; altered.projectId = "project-inventory"; break;
      case "extra": payload.resourceId = "project-inventory"; break;
      case "fingerprint": altered.argumentHash = "0".repeat(64); break;
      case "attempt": altered.attemptId = b.invocationId + ":a2"; break;
      case "logical operation": altered.invocationId = "0".repeat(64); break;
      case "approval": altered.approvalId = "another-approval"; break;
      case "connector": altered.connectorId = "connector-jira-read"; break;
      case "workspace": altered.workspaceId = "other"; break;
      case "organisation": altered.organisationId = "other"; break;
      case "generation": altered.generation++; break;
      case "tool": altered.tool = { ...b.tool, version: 2 }; break;
      case "key": altered.operationKey = "f".repeat(64); break;
    }
    await expect((async () => (await jira.prepareWrite(altered, payload, signal))(100, signal))()).rejects.toThrow();
    if (JSON.stringify(altered) !== JSON.stringify(b)) expect(jira.reconcile(altered).status).toBe("unknown");
    expect(jira.createdIssues()).toHaveLength(1);
  });

it("requires exact runnable registration, provider guarantee, schemas, capability and classification", () => {
  const jira = provider(), tool = jiraSeed(compositionSeed).tools.find(t => t.id === jiraCreate.tool.id)!;
  const reg = (adapters: ProviderWriteAdapter[] = [jira]) => new ToolRegistry([jiraRegistration], adapters, modelFixtureSchemas);
  expect(reg().resolve(tool).adapter).toBe(jira);
  expect(() => reg([]).resolve(tool)).toThrow();
  expect(() => new ToolRegistry([], [], modelFixtureSchemas).resolve(tool)).toThrow();
  expect(() => new ToolRegistry([jiraRegistration], [{ id: jira.id, capability: jira.capability, prepare: async () => async () => ({}) }], modelFixtureSchemas).resolve(tool)).toThrow();
  for (const override of [
    { id: "metadata-write" }, { version: 2 }, { status: "disabled" }, { maxAttempts: 2 }, { sideEffect: "read-only" }, { sideEffect: "non-idempotent" },
    { capabilities: ["external-read"] }, { inputSchema: { ...tool.inputSchema, version: 2 } }, { outputSchema: { ...tool.outputSchema, id: "other" } },
    { connectorRequirement: { providerId: "aws", capabilities: [jira.capability] } }, { connectorRequirement: { providerId: "jira", capabilities: ["jira:read"] } }
  ]) expect(() => reg().resolve({ ...tool, ...override } as ToolDefinition)).toThrow();
  expect(JiraEffectDto.safeParse({ issueKey: "CHECKOUT-1" }).success).toBe(false);
  expect(JiraToolResultDto.safeParse({ issue: "CHECKOUT-1" }).success).toBe(false);
  for (const bad of [{ ...args, description: " " }, { ...args, summary: "x".repeat(121) }, { ...args, description: "x".repeat(601) },
  { ...args, summary: "Review\u202echeckout" }, { ...args, assignee: "maya" }, { ...args, projectKey: "../CHECKOUT" }])
    expect(JiraCreateInputDto.safeParse(bad).success).toBe(false);
});
