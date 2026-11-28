import type { ToolPolicyInput } from "@agentcontext/domain";
import { checkoutConnectorId, checkoutLambda } from "./agent-composition";

/** Opt-in inputs for the existing showcase scenarios. Install through the authenticated management service. */
const defaults = { status: "active", expiresAt: null, scope: { kind: "any" }, subject: { kind: "members" } } as const;
const lambda = { ...defaults, agentProfileId: "agent-lambda-investigator" };
const knowledge = { ...defaults, agentProfileId: "agent-knowledge-assistant" };
const daniel = { kind: "user", userId: "user-daniel" } as const;

export const demoToolPolicies = {
  allowMetrics: { ...lambda, name: "Eligible Lambda metrics", tool: { kind: "family", id: "lambda-metrics" }, effect: "allow" },
  denyLogs: { ...lambda, name: "Restrict Daniel's Lambda logs", tool: { kind: "exact", id: "lambda-logs", version: 1 }, subject: daniel, effect: "deny" },
  reviewConfiguration: { ...lambda, name: "Review Lambda configuration reads", tool: { kind: "exact", id: "lambda-config", version: 2 }, effect: "approval-required" },
  denyCheckoutInventory: { ...lambda, name: "Restrict checkout inventory", tool: { kind: "exact", id: "lambda-list", version: 2 }, effect: "deny",
    scope: { kind: "resource", connectorId: checkoutConnectorId, resourceId: checkoutLambda, region: "eu-west-1", capability: "lambda:inventory" } },
  allowSearch: { ...knowledge, name: "Eligible published search", tool: { kind: "family", id: "search-published" }, effect: "allow" },
  denySearch: { ...knowledge, name: "Restrict Daniel's published search", tool: { kind: "exact", id: "search-published", version: 3 }, subject: daniel, effect: "deny" },
  reviewCitation: { ...knowledge, name: "Review exact citation reads", tool: { kind: "exact", id: "exact-citation", version: 2 }, effect: "approval-required" }
} satisfies Record<string, ToolPolicyInput>;
