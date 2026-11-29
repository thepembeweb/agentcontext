import type { TraceDetail, TraceEvidence, TraceScope, TraceWindow } from "@agentcontext/domain/execution";

export interface ExecutionTraceRepository {
  record(scope: TraceScope, evidence: TraceEvidence, detail: TraceDetail, occurredAt?: string): void;
  page(scope: TraceScope, after: number): TraceWindow | null;
}
