import { expect, it } from "vitest";
import { decisionValidity, ToolPolicyEvaluation } from "@agentcontext/application";
import { evaluateToolPolicies, type ToolPermissionPolicy, type ToolPolicyContext, type ToolPolicyEffect } from "@agentcontext/domain";
import { ToolPermissionPolicyDto } from "@agentcontext/contracts";

const target = { id: "arn:aws:lambda:eu-west-1:000000000000:function:checkout", region: "eu-west-1" } as const;
const context: ToolPolicyContext = { organisationId: "org", workspaceId: "ws", principalId: "user", role: "editor",
  agentProfileId: "agent", profileVersionId: "version", graph: { id: "graph", version: 2 }, generation: 1, executionId: "exec",
  invocationId: "1".repeat(64), attemptId: "1".repeat(64) + ":a1", argumentHash: "2".repeat(64),
  tool: { id: "lambda-metrics", version: 2 }, connectorId: "connector", capability: "cloudwatch:metrics", resource: target };
const row: ToolPermissionPolicy = { id: "rule", name: "Example", organisationId: "org", workspaceId: "ws", revision: 1,
  createdBy: "owner", updatedBy: "owner", createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
  tool: { kind: "exact", ...context.tool }, subject: { kind: "user", userId: "user" }, agentProfileId: "agent",
  scope: { kind: "resource", connectorId: "connector", resourceId: target.id, region: target.region, capability: "cloudwatch:metrics" },
  effect: "deny", status: "active", expiresAt: null };

it.each([
  [["allow"], "allow"], [["deny", "allow"], "deny"], [["deny", "approval-required"], "deny"],
  [["allow", "approval-required"], "approval-required"], [["deny", "approval-required", "allow"], "deny"]
] as const)("resolves %j to %s independently of order or specificity", (effects, expected) => {
  const rules = effects.map((effect: ToolPolicyEffect) => ({ ...row, id: effect, effect,
    subject: effect === "deny" ? { kind: "members" as const } : row.subject }));
  const decision = evaluateToolPolicies(context, rules, 3, 10);
  expect(decision.effect).toBe(expected);
  expect(decision.governing?.id).toBe(expected);
  expect(decision).toEqual(evaluateToolPolicies(context, rules.reverse(), 3, 10));
});

it("matches only the exact eligible subject, execution profile, tool version, and actual scope", () => {
  for (const change of [{ organisationId: "other" }, { workspaceId: "other" }, { principalId: "other" }, { agentProfileId: "other" },
    { tool: { ...context.tool, version: 1 } }, { connectorId: "other" }, { resource: { ...target, region: "us-east-1" } },
    { resource: { ...target, id: "different-arn" } }, { capability: "lambda:inventory" }, { resource: undefined }]) {
    expect(evaluateToolPolicies({ ...context, ...change }, [row], 1, 0).reason).toBe("NO_MATCH");
  }
  const role: ToolPermissionPolicy = { ...row, subject: { kind: "role", role: "editor" }, tool: { kind: "family", id: context.tool.id },
    scope: { kind: "connector", connectorId: "connector" } };
  expect(evaluateToolPolicies({ ...context, tool: { ...context.tool, version: 3 } }, [role], 1, 0).effect).toBe("deny");
  expect(evaluateToolPolicies({ ...context, role: "viewer" }, [role], 1, 0).reason).toBe("NO_MATCH");
  expect(evaluateToolPolicies(context, [{ ...row, status: "disabled" }], 1, 0).reason).toBe("NO_MATCH");
  expect(evaluateToolPolicies(context, [], 0, 0).reason).toBe("NO_MATCH");
});

it.each(["allow", "deny", "approval-required"] as const)("expires %s at equality without resurrection on clock rollback", effect => {
  let now = 99, epoch = 1, generationCurrent = true;
  const evaluation = new ToolPolicyEvaluation({
    epoch: () => epoch, policies: () => [{ ...row, effect, expiresAt: new Date(100).toISOString() }], commit: async () => false
  }, { now: () => new Date(now) }, () => generationCurrent, ToolPermissionPolicyDto);
  const sample = evaluation.prepare(context);
  const original = sample(now);
  expect(original).toMatchObject({ effect, context, applicable: [{ id: row.id, version: 1 }], epoch, validUntil: 100, evaluatedAt: 99 });
  expect(decisionValidity(original, epoch, 100)).toBe("POLICY_DECISION_EXPIRED");
  now++;
  expect(sample(now).reason).toBe("NO_MATCH");
  now -= 10;
  expect(evaluation.prepare(context)(now).reason).toBe("NO_MATCH");
  epoch++;
  expect(decisionValidity(original, epoch, now)).toBe("STALE_POLICY_REVISION");
  expect(sample(now).epoch).toBe(epoch);
  generationCurrent = false;
  expect(() => sample(now)).toThrow("TOOL_POLICY_UNAVAILABLE");
});
