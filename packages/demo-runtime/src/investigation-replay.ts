import { InvestigationReportDto, ProtectedInvestigationInputDto } from "@agentcontext/contracts/investigation";
import type { ExecutionHandler } from "@agentcontext/ports/execution";

/** Browser replay carries no fabricated observations, citations, tool usage or graph trace. */
export const investigationReplay: ExecutionHandler = {
  async execute(run) {
    const access = await run.graphAccess();
    const { question } = ProtectedInvestigationInputDto.parse(access.protectedInput());
    const summary = "Browser mock replay. Run this investigation in the simulated API to collect evidence.";
    const report = InvestigationReportDto.parse({
      kind: "lambda-investigation", mode: "browser-replay", version: 1, synthetic: true,
      id: run.execution.id + ":report", executionId: run.execution.id, observedAt: run.execution.createdAt, question,
      objective: "unsupported", status: "insufficient", summary, resources: [], incident: null, baseline: null,
      observations: [], comparisons: [], hypotheses: [], recommendations: [], evidenceGaps: [summary], evidence: [], citations: [], charts: []
    });
    access.stageResult(JSON.parse(JSON.stringify(report)));
    return { status: "succeeded", summary: "Protected browser mock replay available." };
  }
};
