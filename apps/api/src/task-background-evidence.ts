import { IamState,type TransactionContext } from "@agentcontext/adapters-mongodb";
import { nativeTaskMonitoringEvidence,type ConsumedTaskEvidence } from "@agentcontext/contracts";
import { InvestigationReportDto } from "@agentcontext/contracts/investigation";
import type { TriggerVersion } from "@agentcontext/domain";
import type { ExecutionRecord } from "@agentcontext/domain/execution";

/** Caller must hold current result disclosure authority in this transaction. */
export async function loadTaskReport(tx: TransactionContext, execution: ExecutionRecord) {
  const { organisationId,workspaceId,id: executionId,simulationGeneration } = execution;
  const state = new IamState(tx,organisationId), scope = { workspaceId,executionId,simulationGeneration };
  const terminal = await state.one("exec_records",scope);
  if (terminal?.value.status !== "succeeded" || terminal.value.revision !== execution.revision) return null;
  const result = await state.one("exec_content",{ ...scope,kind: "result",epoch: terminal.epoch });
  const report = InvestigationReportDto.safeParse(result?.value);
  return report.success && report.data.executionId === executionId && report.data.observedAt === execution.createdAt ? report.data : null;
}

export async function backgroundMonitoringEvidence(tx: TransactionContext, execution: ExecutionRecord, version: TriggerVersion) {
  const report = await loadTaskReport(tx,execution);
  const state = new IamState(tx,execution.organisationId), scope = { workspaceId: execution.workspaceId,executionId: execution.id,
    simulationGeneration: execution.simulationGeneration };
  const consumed: ConsumedTaskEvidence[] = [];
  for (const ref of report?.evidence ?? []) {
    const entry = await state.one("exec_evidence",{ ...scope,invocationId: ref.invocationId,ref: ref.resultRef,attemptId: ref.attemptId });
    const invocation = await state.one("exec_invocations",{ ...scope,"value.invocationId": ref.invocationId,"value.status": "succeeded" });
    if (entry && invocation && entry.argumentHash === invocation.value.argumentsHash && entry.ref === "tool:" + entry.attemptId) {
      const { tool,resource,connectorId } = invocation.value;
      consumed.push({ invocationId: entry.invocationId,ref: entry.ref,
        result: { tool,resource,connectorId,attemptId: entry.attemptId,value: entry.value } });
    }
  }
  return nativeTaskMonitoringEvidence(report,execution,version,consumed);
}
