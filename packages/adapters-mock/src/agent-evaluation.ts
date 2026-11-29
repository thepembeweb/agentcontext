import type { AgentDataset, AgentEvaluationRun, AuditEvent } from "@agentcontext/domain";
import type { AgentEvaluationRepository, AgentJudge, AgentJudgeInput } from "@agentcontext/ports";

export class ScriptedAgentJudge implements AgentJudge {
  readonly version = "offline-rubric-v1";
  async judge({ metric, rubric }: AgentJudgeInput): Promise<unknown> {
    const scores = { "context-precision": 0.75, "context-recall": 0.6, faithfulness: 0.9, "answer-relevancy": 0.8,
      "answer-correctness": 0.85, "answer-similarity": 0.95 };
    const score = rubric.id === "reviewed-demo" && rubric.version === 1 ? scores[metric] : null;
    return { method: "scripted-judge", simulated: true, metric, rubric, judgeVersion: this.version,
      score, reason: score === null ? "missing-script" : "scripted-score" };
  }
}

export class InMemoryAgentEvaluations implements AgentEvaluationRepository {
  private readonly versions: AgentDataset[] = [];
  private readonly history = new Map<string, AgentEvaluationRun>();
  constructor(private readonly commit: (event: AuditEvent, apply: (at: string) => boolean) => Promise<boolean>) {}
  datasets() { return structuredClone(this.versions); }
  runs() { return structuredClone([...this.history.values()]); }
  submission(scope: string, key: string) { return structuredClone(this.history.get(JSON.stringify([scope, key]))); }

  async saveDataset(row: AgentDataset, expected: number, event: AuditEvent, current: () => boolean) {
    const saved = structuredClone(row);
    const success = await this.commit(event, at => {
      if (!current() || this.versions.length >= 128 || (this.versions.filter(v => v.id === row.id).at(-1)?.version ?? 0) !== expected) return false;
      saved.createdAt = at;
      this.versions.push(saved);
      return true;
    });
    return success ? structuredClone(saved) : null;
  }

  async saveRun(row: AgentEvaluationRun, scope: string, key: string, event: AuditEvent, current: () => boolean) {
    const identity = JSON.stringify([scope, key]), saved = structuredClone(row);
    const success = await this.commit(event, at => {
      if (!current() || this.history.has(identity) || this.history.size >= 256) return false;
      saved.completedAt = at;
      this.history.set(identity, saved);
      return true;
    });
    return success ? structuredClone(saved) : null;
  }
}
