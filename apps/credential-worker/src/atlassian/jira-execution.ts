import {
  currentExecutionPolicy, fingerprint, IamState, MongoExecutionStore, MongoExecutionTools,
  type Attribution, type ExecutionAuthority, type MongoInfrastructure, type TransactionContext
} from "@agentcontext/adapters-mongodb";
import { ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";
import { CheckpointJsonDto, ToolArgumentsDto } from "@agentcontext/contracts/execution";
import type { AtlassianOperationalBinding } from "@agentcontext/contracts/atlassian-onboarding";
import { atlassianJiraEvidence, atlassianJiraReadResult, jiraReadCapability, jiraReadVersion, type AtlassianJiraRead } from "@agentcontext/contracts/jira-reads";
import { canonicalJson, guardrailLimits, inspectJson, sha256 } from "@agentcontext/domain";
import type { ToolInvocationIntent } from "@agentcontext/domain/execution";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import type { z } from "zod";
import type { ToolAttemptReceiptDto } from "@agentcontext/contracts/execution";
import { AtlassianFailure } from "./transport";

export type JiraExecutionAuthority = ExecutionAuthority;
const deny = (): never => { throw new AtlassianFailure("authority-denied"); };
type Unit = Parameters<Parameters<MongoExecutionStore["withExecution"]>[2]>[0];

export function jiraExecutionRead(runtime: MongoInfrastructure, actor: Attribution, clock: Clock, ids: IdGenerator,
  authority: JiraExecutionAuthority, request: AtlassianJiraRead, cancellation: AbortSignal,
  currentConnector: (tx: TransactionContext, binding: AtlassianOperationalBinding, result: boolean) => Promise<number>) {
  return atlassianExecutionRead(runtime, actor, clock, ids, authority, request, cancellation, currentConnector, {
    provider: "jira", version: jiraReadVersion, capability: jiraReadCapability, resources: request.projects,
    resultSchema: atlassianJiraReadResult, evidenceSchema: atlassianJiraEvidence, evidenceResources: "projects"
  });
}

export function atlassianExecutionRead<Result extends { binding: AtlassianOperationalBinding; result: unknown },
  Evidence extends Result & { args: unknown }>(
  runtime: MongoInfrastructure, actor: Attribution, clock: Clock, ids: IdGenerator, authority: JiraExecutionAuthority,
  request: { receipt: z.infer<typeof ToolAttemptReceiptDto>; operation: string; args: unknown; deadline: number; id: string },
  cancellation: AbortSignal,
  currentConnector: (tx: TransactionContext, binding: AtlassianOperationalBinding, result: boolean) => Promise<number>,
  config: { provider: "jira" | "confluence"; version: number; capability: string; resources: readonly string[];
    resultSchema: z.ZodType<Result>; evidenceSchema: z.ZodType<Evidence>; evidenceResources: keyof Evidence & ("projects" | "resources") }) {
  const { receipt } = request, { fence } = receipt;
  const { resources, capability } = config;
  const args = ToolArgumentsDto.parse(request.args);
  let deadline = Math.min(request.deadline, clock.now().getTime() + 30_000);
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(Math.max(0, deadline - clock.now().getTime()))]);
  const budget = { signal, remainingMS: () => signal.aborted ? 0 : deadline - clock.now().getTime() };
  function checkLocal() {
    if (signal.aborted || budget.remainingMS() <= 0) deny();
  }
  function bound(until: number) {
    deadline = Math.min(deadline, until);
    checkLocal();
  }
  const store = new MongoExecutionStore(runtime, actor, fence.simulationGeneration, authority, clock, ids, signal);
  const argumentHash = sha256(canonicalJson(args));
  let admittedEpoch: number | undefined, publicationPin: AtlassianOperationalBinding | undefined;
  const tool = { id: request.operation, version: config.version };

  async function check(u: Unit, intent: ToolInvocationIntent) {
    const { row, scope, tx, now } = u, { value: record } = row;
    const pinnedTool = record.compositionSnapshot.tools.find(item =>
      item.tool.id === tool.id && item.tool.version === tool.version);
    const binding = record.compositionSnapshot.connectorBindings.find(item => item.connectorId === request.id);
    const resource = intent.resource;
    if (!row.authorityRole || record.trigger || pinnedTool?.connectorId !== request.id ||
        binding?.mode !== "independent" || !binding.requiredCapabilities.includes(capability) ||
        resources.some(id => !binding.resourceIds.includes(id)) ||
        fingerprint(intent.tool) !== fingerprint(tool) || intent.effect !== "read-only" ||
        intent.invocationId !== receipt.invocationId || intent.connectorId !== request.id ||
        intent.argumentsHash !== await argumentHash || !resource || resource.region !== undefined ||
        resource.id !== resources[0] || (resource.members?.some(member => member.region !== undefined) ?? false) ||
        fingerprint(resource.members?.map(member => member.id) ?? [resource.id]) !== fingerprint(resources)) return deny();

    const state = new IamState(tx, scope.organisationId);
    if (config.provider === "confluence" && (await state.workspace(scope.workspaceId))?.type !== "agent") return deny();
    const stored = await state.one("exec_definitions", { workspaceId: scope.workspaceId, kind: "tool",
      "value.id": tool.id, "value.version": tool.version });
    const definition = ToolDefinitionDto.safeParse(stored?.value);
    if (!definition.success || definition.data.status !== "active" || definition.data.sideEffect !== "read-only" ||
        definition.data.connectorRequirement?.providerId !== config.provider ||
        fingerprint(definition.data.connectorRequirement.capabilities) !== fingerprint([capability])) return deny();
    const decision = await currentExecutionPolicy(tx, {
      ...scope, generation: scope.simulationGeneration, role: row.authorityRole, principalId: row.principalId,
      agentProfileId: record.agentProfileId, profileVersionId: record.compositionSnapshot.agentProfileVersionId,
      graph: record.compositionSnapshot.graph, tool, invocationId: intent.invocationId, resource,
      connectorId: request.id, argumentHash: intent.argumentsHash, attemptId: receipt.attemptId,
      capability
    }, now);
    // Protected read composition currently admits operations that require no human approval.
    if (decision.effect !== "allow" || (admittedEpoch !== undefined && decision.epoch !== admittedEpoch)) return deny();
    admittedEpoch ??= decision.epoch;
    if (u.dispatchUntil === undefined) return deny();
    bound(Math.min(u.dispatchUntil, decision.validUntil ?? Infinity));
  }

  const effects = new MongoExecutionTools(store, fence, async (u, intent, phase) => {
    await check(u, intent);
    if (phase === "issue" || phase === "result") {
      if (!publicationPin) return deny();
      bound(await currentConnector(u.tx, publicationPin, phase === "result"));
      // Also contend in a historical retrieval transaction, which does not settle the ledger.
      u.fenceProtectedTool();
    }
    return { approvalRequired: false, validUntil: deadline };
  });

  return {
    checkLocal,
    remainingMS: budget.remainingMS,
    async admit(binding: AtlassianOperationalBinding) {
      publicationPin = binding;
      const invocation = await effects.find(receipt.invocationId);
      if (!invocation || !await effects.markIssue(receipt, invocation.idempotencyKey, args, budget)) deny();
      checkLocal();
    },
    fence(tx: TransactionContext, historical: boolean) {
      return store.withProtectedToolExecution(tx, fence, async u => {
        const intent = await effects.issuedInvocation(u, receipt, historical);
        await check(u, intent);
      });
    },
    async existing(binding: AtlassianOperationalBinding) {
      publicationPin = binding;
      const stored = await effects.retrieve(receipt.invocationId, "tool:" + receipt.attemptId, budget);
      checkLocal();
      const evidence = config.evidenceSchema.safeParse(stored?.value);
      if (!stored || !evidence.success || stored.attemptId !== receipt.attemptId ||
          fingerprint(evidence.data.binding) !== fingerprint(binding) ||
          fingerprint(evidence.data.args) !== fingerprint(args) ||
          fingerprint(evidence.data[config.evidenceResources]) !== fingerprint(resources)) return deny();
      return evidence.data;
    },
    async publish(value: Result) {
      const { result, binding } = config.resultSchema.parse(value);
      const inspection = inspectJson(result, guardrailLimits.providerBytes, { content: true });
      if (inspection !== "allow" && inspection !== "instruction-like") throw new AtlassianFailure("malformed-response");
      const invocation = await effects.find(receipt.invocationId);
      if (!invocation) return deny();
      const argsHash = await argumentHash;
      publicationPin = binding;
      await effects.publish(receipt, { effect: "completed", resultRef: "tool:" + receipt.attemptId }, {
        tool, connectorId: request.id, attemptId: receipt.attemptId, argumentHash: argsHash,
        resource: invocation.resource, value: CheckpointJsonDto.parse(config.evidenceSchema.parse({ ...value, args, [config.evidenceResources]: resources }))
      }, budget);
      checkLocal();
    }
  };
}
