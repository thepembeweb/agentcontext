import type { TraceDetail, TraceEvidence, TraceScope, TraceWindow } from "@agentcontext/domain/execution";

export interface ExecutionTraceRepository {
  record(scope: TraceScope, evidence: TraceEvidence, detail: TraceDetail, occurredAt?: string): void;
  /** Report a dropped observation without retaining its payload. */
  markLost?(scope: TraceScope, missingAuthority: boolean): void;
  page(scope: TraceScope, after: number): TraceWindow | null;
}

/** Diagnostic delivery is synchronous. Neither the sink nor loss reporting controls the caller. */
export function safeTraceObserver<A extends unknown[]>(observer?: ((...args: A) => void) | undefined,
  lost?: ((...args: A) => void) | undefined) {
  return (...args: A): void => {
    try { observer?.(...args); }
    catch {
      try { lost?.(...args); } catch { /* The loss reporter may also be unavailable. */ }
    }
  };
}

export function recordTrace(sink: ExecutionTraceRepository | undefined, scope: TraceScope, evidence: TraceEvidence,
  detail: TraceDetail, occurredAt?: string): void {
  if (!sink) return;
  try { sink.record(scope, evidence, detail, occurredAt); }
  catch {
    try { sink.markLost?.(scope, detail.kind === "connector"); } catch { /* No independent loss signal remains. */ }
  }
}
