import { prepareExecutionInvocations } from "@agentcontext/application/execution";
import type { MongoExecutionTools } from "@agentcontext/adapters-mongodb";
import { ToolInvocationInputDto, ToolAttemptOutcomeDto } from "@agentcontext/contracts/execution";
import { ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import type { CompositionDefinitions } from "@agentcontext/ports";
import type { ExecutionToolLedger } from "@agentcontext/ports/execution";

export function durableToolLedger(execution: ExecutionRecord,catalog: CompositionDefinitions,effects: MongoExecutionTools): ExecutionToolLedger {
  const prepare = prepareExecutionInvocations(execution,catalog,{ intentInput: ToolInvocationInputDto,tool: ToolDefinitionDto });
  return {
    invocationBudget: () => effects.invocationBudget(), recordedIntent: async occurrence => effects.find(await prepare.invocationFor(occurrence)),
    async ensureIntent(raw) { const i = await prepare.prepare(raw); return typeof i === "string" ? { status: i } : effects.ensureIntent(i); },
    admitAttempt: (id,revision) => effects.claim(id,revision),
    async recordOutcome(receipt,revision,value) { return effects.settle(receipt,revision,ToolAttemptOutcomeDto.parse(value)); },
    async recover(raw,revision) {
      const i = await prepare.prepare(raw);
      if (typeof i === "string") return { status: i };
      const current = await effects.find(i.invocationId);
      if (!current || current.revision !== revision || current.idempotencyKey !== i.idempotencyKey) return { status: "stale_revision" };
      return effects.recover(i.invocationId);
    },
    retainLateEvidence: (receipt,evidence) => effects.retainLateEvidence(receipt,evidence)
  };
}
