import { executionCursor, nextFencingToken, type ExecutionActivity, type ExecutionRecord, type TraceDetail } from "@agentcontext/domain/execution";
import { decode,type Row } from "./schema";
import { fail } from "./errors";
import type { TransactionContext } from "./transaction";
export type ExecutionRow = Row<"exec_records">;
export const executionScope = (r: ExecutionRecord) => ({ organisationId: r.organisationId, workspaceId: r.workspaceId,
  executionId: r.id, simulationGeneration: r.simulationGeneration });
export function next(current: number) {
  const value = nextFencingToken(current);
  if (value === null) fail("conflict");
  return value;
}
export interface ExecutionUnit {
  tx: TransactionContext;
  row: ExecutionRow;
  scope: ReturnType<typeof executionScope>;
  now: number;
  activity(type: ExecutionActivity, ordinal?: number): Promise<void>;
  trace(detail: TraceDetail): Promise<void>;
}
export function unit(tx: TransactionContext, row: ExecutionRow, now: number): ExecutionUnit {
  const scope = executionScope(row.value), at = new Date(now).toISOString();
  return { tx, row, scope, now,
    async activity(type, ordinal) {
      const sequence = row.eventHead = next(row.eventHead);
      await tx.collection("exec_events").insertOne(decode("exec_events",{ ...scope,schemaVersion: 1,revision: row.value.revision,
        value: { executionId: row.executionId,generation: row.simulationGeneration,eventId: executionCursor(row.executionId,row.simulationGeneration,sequence),
          occurredAt: at,ordinal: ordinal ?? null,type,sequence } }));
    },
    async trace(detail) {
      const sequence = row.traceHead = next(row.traceHead);
      await tx.collection("exec_traces").insertOne(decode("exec_traces",{ ...scope,schemaVersion: 1,
        value: { sequence,occurredAt: at,observedAt: at,evidence: "committed",detail } }));
    }
  };
}
