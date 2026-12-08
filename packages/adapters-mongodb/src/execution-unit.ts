import { randomBytes } from "node:crypto";
import type { MongoExecutionStore } from "./execution-store";
import { ToolAttemptReceiptDto } from "@agentcontext/contracts/execution";
import type { ExecutionFence } from "@agentcontext/domain/execution";
import { executionCursor, nextFencingToken, traceLimits, type ExecutionActivity, type ExecutionRecord, type TraceDetail } from "@agentcontext/domain/execution";
import { safeContent } from "@agentcontext/domain";
import { decode,parse,type Row } from "./schema";
import { fail } from "./errors";
import type { TransactionContext } from "./transaction";
// Leases also include timestamps. Retain precisely the canonical ownership identity.
const fenceIdentity = ToolAttemptReceiptDto.shape.fence.strip().readonly();
export const captureFence = (value: ExecutionFence) => parse(fenceIdentity,value);

export type ExecutionRow = Row<"exec_records">;
export const executionScope = (r: ExecutionRecord) => ({ organisationId: r.organisationId, workspaceId: r.workspaceId,
  executionId: r.id, simulationGeneration: r.simulationGeneration });
export function next(current: number) {
  const value = nextFencingToken(current);
  if (value === null) fail("conflict");
  return value;
}
export async function policyEpoch(tx: TransactionContext, scope: { organisationId: string; workspaceId: string }) {
  const [latest] = await tx.collection("exec_policies").page({ organisationId: scope.organisationId, workspaceId: scope.workspaceId },{ epoch: -1 },1);
  return latest ? decode("exec_policies",latest).epoch : 0;
}
export interface ExecutionUnit {
  tx: TransactionContext;
  row: ExecutionRow;
  scope: ReturnType<typeof executionScope>;
  now: number;
  readonly dispatchUntil?: number;
  fenceProtectedTool(): void;
  activity(type: ExecutionActivity, ordinal?: number): Promise<void>;
  trace(detail: TraceDetail): Promise<void>;
}
export function unit(tx: TransactionContext, row: ExecutionRow, now: number): ExecutionUnit {
  const scope = executionScope(row.value), at = new Date(now).toISOString();
  return { tx, row, scope, now,
    fenceProtectedTool() {
      // Lease replacement, cancellation and recovery all write this row. Keep the lease epoch intact.
      row.protectedToolFence = !row.protectedToolFence;
    },
    async activity(type, ordinal) {
      const sequence = row.eventHead = next(row.eventHead);
      await tx.collection("exec_events").insertOne(decode("exec_events",{ ...scope,schemaVersion: 1,revision: row.value.revision,
        value: { executionId: row.executionId,generation: row.simulationGeneration,eventId: executionCursor(row.executionId,row.simulationGeneration,sequence),
          occurredAt: at,ordinal: ordinal ?? null,type,sequence } }));
    },
    async trace(detail) {
      if (!safeContent(detail,traceLimits.bytes)) fail("invalid_record");
      const sequence = row.traceHead = next(row.traceHead);
      await tx.collection("exec_traces").insertOne(decode("exec_traces",{ ...scope,schemaVersion: 1,
        value: { sequence,occurredAt: at,observedAt: at,evidence: "committed",detail } }));
      if (sequence > traceLimits.events) await tx.collection("exec_traces").deleteOne({ ...scope,"value.sequence": sequence-traceLimits.events });
    }
  };
}

// Internal to the server adapter. Only the two receipt-checked recorders use this lookup.
export async function originalExecution(tx: TransactionContext,store: MongoExecutionStore,fence: ExecutionFence) {
  if (store.generation !== fence.simulationGeneration) fail("conflict");
  const doc = await tx.collection("exec_records").findOne({ ...store.actor,executionId: fence.executionId,simulationGeneration: fence.simulationGeneration });
  if (!doc) fail("not_found");
  return unit(tx,decode("exec_records",doc),store.clock.now().getTime());
}

// Ephemeral bearer proof for the trusted dispatch callback. Only its digest enters MongoDB.
export const issueSecret = () => randomBytes(32).toString("hex");
