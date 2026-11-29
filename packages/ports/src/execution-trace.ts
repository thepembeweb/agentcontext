import type { TraceDetail, TraceEvidence, TraceScope, TraceWindow } from "@agentcontext/domain/execution";

export interface ExecutionTraceRepository {
  record(scope: TraceScope, evidence: TraceEvidence, detail: TraceDetail, occurredAt?: string): void;
  /** Report a dropped observation without retaining its payload. */
  markLost?(scope: TraceScope, missingAuthority: boolean): void;
  page(scope: TraceScope, after: number): TraceWindow | null;
}

/** Normal observers finish synchronously. Contain accidental promise rejections without awaiting the observer. */
function observe(work: () => unknown, lost: () => unknown): void {
  const reportLoss = () => {
    try {
      const report = lost();
      if (report !== undefined) void Promise.resolve(report).catch(() => {});
    } catch { /* The independent loss signal can also be unavailable. */ }
  };
  try {
    const result = work();
    if (result !== undefined) void Promise.resolve(result).catch(reportLoss);
  } catch { reportLoss(); }
}

export function safeTraceObserver<A extends unknown[]>(observer?: ((...args: A) => void) | undefined,
  lost?: ((...args: A) => void) | undefined) {
  return (...args: A): void => {
    if (observer) observe(() => observer(...args), () => lost?.(...args));
  };
}

export function recordTrace(sink: ExecutionTraceRepository | undefined, scope: TraceScope, evidence: TraceEvidence,
  detail: TraceDetail, occurredAt?: string): void {
  if (sink) observe(() => sink.record(scope, evidence, detail, occurredAt), () => sink.markLost?.(scope, detail.kind === "connector"));
}
