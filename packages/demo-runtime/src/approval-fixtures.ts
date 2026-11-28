import type { ModelJsonObject, VersionedReference } from "@agentcontext/domain";
import type { ExecutionHandler, ToolGateway } from "@agentcontext/ports/execution";
import { checkoutLambda } from "./agent-composition";
import { demoToolPolicies } from "./tool-policy-fixtures";

export const demoApprovalOperations = {
  metrics: { tool: { id: "lambda-metrics", version: 1 }, args: { functionName: "checkout", minutes: 15 },
    policy: { ...demoToolPolicies.allowMetrics, effect: "approval-required" } },
  configuration: { tool: { id: "lambda-config", version: 2 }, args: { resourceId: checkoutLambda, region: "eu-west-1" },
    policy: demoToolPolicies.reviewConfiguration },
  inventory: { tool: { id: "lambda-list", version: 2 }, args: { region: "eu-west-1" },
    policy: { ...demoToolPolicies.denyCheckoutInventory, effect: "approval-required" } }
} as const;

/** Opt-in synthetic handler fixture. Preparation ends at an unadmitted ledger intent. */
export async function prepareApprovalFixture(run: Parameters<ExecutionHandler["execute"]>[0], gateway: ToolGateway,
  tool: VersionedReference, args: ModelJsonObject, ordinal = 0) {
  const access = await run.graphAccess(), checkpointId = "approval-fixture";
  if (!access.checkpoint(checkpointId)) {
    const result = await run.persistCheckpoint({ id: checkpointId, namespace: "", parentId: null, graph: run.execution.compositionSnapshot.graph,
      formatVersion: 1, state: { fixture: true }, pendingWrites: [] });
    if (result !== "persisted") throw new Error("Fixture checkpoint unavailable");
  }
  const resource = await gateway.selectResource({ access, signal: run.signal, retainLate: async () => {} }, tool, args);
  const result = await run.toolLedger.ensureIntent({ occurrence: { namespace: "", nodeId: "review", occurrence: "fixture", ordinal },
    checkpointId, tool, arguments: args, ...(resource && { resource }) });
  if (!("record" in result)) throw new Error("Fixture intent unavailable: " + result.status);
  return { access, intent: result.record };
}
