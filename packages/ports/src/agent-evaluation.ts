import type { AgentDataset, AgentEvaluationRun, AuditEvent, QualityMetric, VersionedReference } from "@agentcontext/domain";

export interface AgentJudgeInput {
  metric: QualityMetric; rubric: VersionedReference; reference: string | null; answer: string; excerpts: string[];
}
export interface AgentJudge {
  readonly version: string;
  judge(input: AgentJudgeInput): Promise<unknown>;
}
export interface AgentEvaluationRepository {
  datasets(): AgentDataset[];
  runs(): AgentEvaluationRun[];
  submission(scope: string, key: string): AgentEvaluationRun | undefined;
  saveDataset(row: AgentDataset, expected: number, audit: AuditEvent, current: () => boolean): Promise<AgentDataset | null>;
  saveRun(row: AgentEvaluationRun, scope: string, key: string, audit: AuditEvent, current: () => boolean): Promise<AgentEvaluationRun | null>;
}
