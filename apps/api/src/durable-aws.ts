import type { ProtectedToolGateway } from "@agentcontext/application/execution";
import { currentExecutionPolicy, PersistenceError, type Attribution, type MongoExecutionStore, type MongoExecutionTools,
  type ToolCheck, type TransactionContext } from "@agentcontext/adapters-mongodb";
import { lambdaToolContracts, lambdaToolOperation } from "@agentcontext/contracts/lambda-tools";
import type { CompositionSnapshot, ToolDefinition } from "@agentcontext/domain";
import type { ExecutionFence, ExecutionRecord } from "@agentcontext/domain/execution";
import type { CompositionDefinitions, RuntimeApprovals } from "@agentcontext/ports";
import { durableToolLedger } from "./durable-tool-ledger";

/** Trusted host wiring for an explicitly configured protected workload. The ordinary host receives tool results only. */
export interface DurableAwsControls {
  gateway: ProtectedToolGateway;
  effects(store: MongoExecutionStore,fence: ExecutionFence,check: ToolCheck): MongoExecutionTools;
  checkDisclosure(tx: TransactionContext,actor: Attribution,execution: ExecutionRecord,now: number): Promise<number>;
  approvals?: (store: MongoExecutionStore,fence: ExecutionFence) => RuntimeApprovals;
}

const deny = (): never => { throw new PersistenceError("not_found"); };
export function isProtectedAwsInvestigation(snapshot: CompositionSnapshot) {
  return snapshot.graph.id === "graph-investigator" && snapshot.graph.version === 2 && snapshot.tools.length > 0 &&
    snapshot.connectorBindings.length === 1 && snapshot.connectorBindings[0]?.mode === "managed" &&
    snapshot.tools.every(({ tool,connectorId }) => !!lambdaToolOperation(tool) && connectorId === snapshot.connectorBindings[0]?.connectorId);
}
export function isProtectedAwsDefinition(definition: ToolDefinition) {
  const op = lambdaToolOperation(definition);
  return !!op && definition.status === "active" && definition.sideEffect === "read-only" &&
    definition.connectorRequirement?.providerId === "aws" && definition.connectorRequirement.capabilities.length === 1 &&
    definition.connectorRequirement.capabilities[0] === lambdaToolContracts[op].capability;
}

export function workerAws(store: MongoExecutionStore,execution: ExecutionRecord,fence: ExecutionFence,
  catalog: CompositionDefinitions,control: DurableAwsControls) {
  const snapshot = execution.compositionSnapshot;
  if (!isProtectedAwsInvestigation(snapshot) || execution.trigger) return deny();
  const effects = control.effects(store,fence,async (unit,intent) => {
    const op = lambdaToolOperation(intent.tool);
    const role = unit.row.authorityRole;
    if (!op || !role || intent.effect !== "read-only" || intent.connectorId !== snapshot.connectorBindings[0]?.connectorId ||
      !intent.resource || (op === "inventory") !== (intent.resource.members !== undefined)) return deny();
    const context = {
      organisationId: execution.organisationId,workspaceId: execution.workspaceId,principalId: execution.principalId,role,
      agentProfileId: execution.agentProfileId,profileVersionId: snapshot.agentProfileVersionId,graph: snapshot.graph,
      generation: execution.simulationGeneration,executionId: execution.id,invocationId: intent.invocationId,attemptId: null,
      argumentHash: intent.argumentsHash,tool: intent.tool,connectorId: intent.connectorId,capability: lambdaToolContracts[op].capability,
      resource: intent.resource
    };
    const decision = await currentExecutionPolicy(unit.tx,context,unit.now);
    let preflightUntil = Infinity;
    if (op === "logs") {
      const { id,version,capability } = lambdaToolContracts.configuration;
      const preflight = await currentExecutionPolicy(unit.tx,{ ...context,tool: { id,version },capability },unit.now);
      if (preflight.effect !== "allow") return deny();
      preflightUntil = preflight.validUntil ?? Infinity;
    }
    if (decision.effect === "deny" || decision.effect === "approval-required" && !control.approvals) return deny();
    return { approvalRequired: decision.effect === "approval-required",validUntil: Math.min(unit.row.authorityUntil,decision.validUntil ?? Infinity,preflightUntil) };
  });
  if (!effects.readProtected) throw new PersistenceError("unavailable");
  const approvals: RuntimeApprovals = control.approvals?.(store,fence) ?? {
    assess: async () => null, evidence: async () => () => false, request: async () => deny(), consume: async () => deny()
  };
  return { effects,ledger: durableToolLedger(execution,catalog,effects),approvals,
    tools: control.gateway.forDurableProtectedReads(execution,approvals,tool => !!lambdaToolOperation(tool)) };
}
