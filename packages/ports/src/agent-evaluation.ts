import type { AgentDataset, AgentEvaluationRun, AuditEvent, VersionedReference } from "@agentcontext/domain";

export type AgentJudgeInput = { rubric: VersionedReference } & (
  | { metric: "answer-relevancy"; question: string; answer: string }
  | { metric: "answer-correctness" | "answer-similarity"; reference: string; answer: string }
  | { metric: "faithfulness"; answer: string; excerpts: string[] }
  | { metric: "context-precision" | "context-recall"; question: string; excerpts: string[]; expectedExcerpts: string[] }
);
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
