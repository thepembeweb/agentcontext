import type { ProtectedToolGateway } from "@agentcontext/application/execution";
import { currentExecutionPolicy, PersistenceError, type Attribution, type AwsDisclosureAuthority, type MongoExecutionStore, type MongoExecutionTools,
  type ToolCheck, type TransactionContext } from "@agentcontext/adapters-mongodb";
import { isProtectedAwsInvestigation, lambdaToolContracts, lambdaToolOperation } from "@agentcontext/contracts/lambda-tools";
import type { ToolDefinition, TriggerVersion } from "@agentcontext/domain";
import type { ExecutionFence, ExecutionRecord } from "@agentcontext/domain/execution";
import type { CompositionDefinitions, RuntimeApprovals } from "@agentcontext/ports";
import type { ToolGateway } from "@agentcontext/ports/execution";
import { durableToolLedger } from "./durable-tool-ledger";

/** Trusted host wiring for an explicitly configured protected workload. The ordinary host receives tool results only. */
export interface DurableAwsControls {
  gateway: { forDurableProtectedReads(...args: Parameters<ProtectedToolGateway["forDurableProtectedReads"]>): ToolGateway };
  effects(store: MongoExecutionStore,fence: ExecutionFence,check: ToolCheck): MongoExecutionTools;
  checkDisclosure(tx: TransactionContext,actor: Attribution,execution: ExecutionRecord,now: number,authority: AwsDisclosureAuthority): Promise<number>;
  checkGraphDisclosure?: boolean;
  approvals?: (store: MongoExecutionStore,fence: ExecutionFence) => RuntimeApprovals;
}

const deny = (): never => { throw new PersistenceError("not_found"); };
export function isProtectedAwsDefinition(definition: ToolDefinition) {
  const op = lambdaToolOperation(definition);
  return !!op && definition.status === "active" && definition.sideEffect === "read-only" &&
    definition.connectorRequirement?.providerId === "aws" && definition.connectorRequirement.capabilities.length === 1 &&
    definition.connectorRequirement.capabilities[0] === lambdaToolContracts[op].capability;
}

type CheckTaskTool = (tx: TransactionContext, intent: Parameters<ToolCheck>[1]) => Promise<boolean>;

export function awsToolCheck(supportsApprovals: boolean, checkTaskTool?: CheckTaskTool): ToolCheck {
  return async (unit,intent) => {
    const execution = unit.row.value, snapshot = execution.compositionSnapshot;
    if (!isProtectedAwsInvestigation(snapshot) || (execution.trigger && !execution.background) ||
        (execution.background && (!checkTaskTool || !await checkTaskTool(unit.tx,intent)))) return deny();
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
    if (decision.effect === "deny" || decision.effect === "approval-required" && !supportsApprovals) return deny();
    return { approvalRequired: decision.effect === "approval-required",validUntil: Math.min(unit.row.authorityUntil,decision.validUntil ?? Infinity,preflightUntil) };
  };
}

export function workerAws(store: MongoExecutionStore,execution: ExecutionRecord,fence: ExecutionFence,
  catalog: CompositionDefinitions,control: DurableAwsControls,checkTaskTool?: CheckTaskTool,taskVersion?: TriggerVersion) {
  if (!isProtectedAwsInvestigation(execution.compositionSnapshot) || (!!execution.trigger !== !!checkTaskTool) || (!!execution.background !== !!taskVersion)) return deny();
  const effects = control.effects(store,fence,awsToolCheck(!!control.approvals,checkTaskTool));
  if (!effects.readProtected) throw new PersistenceError("unavailable");
  const approvals: RuntimeApprovals = control.approvals?.(store,fence) ?? {
    assess: async () => null, evidence: async () => () => false, request: async () => deny(), consume: async () => deny()
  };
  return { effects,ledger: durableToolLedger(execution,catalog,effects),approvals,
    tools: control.gateway.forDurableProtectedReads(execution,approvals,tool => !!lambdaToolOperation(tool),taskVersion) };
}
