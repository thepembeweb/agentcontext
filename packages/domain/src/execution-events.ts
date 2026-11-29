export const executionActivity = [
  "queued",
  "running",
  "recovered",
  "waiting-human",
  "approval-requested", "approval-approved", "approval-denied", "approval-expired", "approval-invalidated", "approval-consumed", "resume-queued", "resumed",
  "write-proposed", "write-entered", "write-confirmed", "write-reconciliation-attempted", "write-reconciliation-confirmed", "write-reconciliation-absent", "write-reconciliation-unresolved",
  "waiting-tool",
  "succeeded",
  "failed",
  "cancelled",
  "cancellation-requested",
  "model-reserved",
  "model-settled",
  "tool-admitted",
  "tool-succeeded",
  "tool-failed",
  "tool-outcome-unknown",
  "checkpoint"
] as const;
export type ExecutionActivity = (typeof executionActivity)[number];
export interface ExecutionEvent {
  executionId: string;
  generation: number;
  sequence: number;
  eventId: string;
  occurredAt: string;
  type: ExecutionActivity;
  ordinal: number | null;
}
export function executionCursor(executionId: string, generation: number, sequence: number) {
  return generation + "." + sequence + "." + executionId;
}
export function cursorSequence(cursor: string, executionId: string, generation: number): number | null {
  const sequence = Number(cursor.split(".", 3)[1]);
  return Number.isSafeInteger(sequence) && sequence >= 0 && cursor === executionCursor(executionId, generation, sequence)
    ? sequence
    : null;
}
export const executionReplayLimit = 32;
export const executionRetention = 256;
