import { BSON } from "mongodb";
import { IamState } from "./iam-state";
import { fail } from "./errors";
import { decode, fingerprint, type Row } from "./schema";
import { executionScope, type ExecutionRow } from "./execution-unit";
import type { TransactionContext } from "./transaction";

type Status = Row<"exec_continuity">["outcome"];
function pinOf(row: ExecutionRow) {
  return fingerprint([row.organisationId,row.workspaceId,row.principalId,row.sessionId,row.executionId,row.simulationGeneration,
    "agent:execute",row.authorityRevision,row.authorityRole,row.authorityUntil,row.value.compositionSnapshot]);
}
function relevant(row: ExecutionRow, change: Row<"iam_changes">): Status | null {
  if (change.workspaceId && change.workspaceId !== row.workspaceId || change.principalId && change.principalId !== row.principalId ||
      change.sessionId && change.sessionId !== row.sessionId || change.subjectRole && change.subjectRole !== row.authorityRole) return null;
  if (change.grantEffect) {
    const snapshot = row.value.compositionSnapshot;
    const needed = change.resourceType === "agent" && change.resourceId === row.value.agentProfileId && change.actions.some(a => a === "agent:execute" || a === "agent:read") ||
      change.resourceType === "skill" && snapshot.skills.some(s => s.id === change.resourceId) && change.actions.includes("skill:read") ||
      change.resourceType === "tool" && snapshot.tools.some(t => t.tool.id === change.resourceId) && change.actions.includes("tool:execute");
    if (!needed) return null;
    if (change.operation === "resource-grant:add" && change.grantEffect === "deny" &&
        (!change.grantExpiresAt || Date.parse(change.grantExpiresAt) > Date.parse(change.timestamp))) return "interrupted";
    // Prior effective grants may have provided an alternative allow.
    return change.operation === "resource-grant:remove" && change.grantEffect === "allow" ? "unproven" : null;
  }
  if (["membership:remove","workspace:archive","session:revoke","password:rotate","password:reset"].includes(change.operation)) return "interrupted";
  if (change.connectorPolicyChange && !row.value.compositionSnapshot.connectorBindings.length) return null;
  if (["user:provision","workspace:create","membership:add"].includes(change.operation)) return null;
  return "unproven";
}
export async function verifiedThrough(tx: TransactionContext,row: ExecutionRow,revision: number,now: number) {
  if (now >= row.authorityUntil) return false;
  if (row.authorityRevision === revision) return true;
  const progress = await tx.collection("exec_continuity").findOne({ ...executionScope(row.value),operationId: "continuation" });
  if (!progress) return false;
  const cursor = decode("exec_continuity",progress);
  return cursor.pinHash === pinOf(row) && cursor.start === row.authorityRevision && cursor.watermark === revision && cursor.scanned === revision &&
    cursor.outcome === "complete";
}
/** The cursor is held exclusively in the database. Callers can set only the per-page work budget. */
export async function scanExecutionHistory(tx: TransactionContext,row: ExecutionRow,limit = 32) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64) fail("invalid_input");
  const scope = executionScope(row.value), filter = { ...scope,operationId: "continuation" }, pinHash = pinOf(row);
  const current = await new IamState(tx,row.organisationId).revision();
  const found = await tx.collection("exec_continuity").findOne(filter);
  const cursor: Row<"exec_continuity"> = found ? decode("exec_continuity",found) : { ...filter,schemaVersion: 1,pinHash,
    principalId: row.principalId,sessionId: row.sessionId,start: row.authorityRevision,scanned: row.authorityRevision,watermark: current,outcome: "pending" };
  if (cursor.pinHash !== pinHash || cursor.principalId !== row.principalId || cursor.sessionId !== row.sessionId || cursor.start !== row.authorityRevision ||
      cursor.watermark > current || cursor.start > current || cursor.outcome === "complete" && cursor.scanned !== cursor.watermark) fail("invalid_record");
  const previous = { scanned: cursor.scanned,watermark: cursor.watermark,outcome: cursor.outcome };
  if (cursor.outcome === "complete" && cursor.watermark < current) { cursor.outcome = "pending"; cursor.watermark = current; }
  if (cursor.outcome !== "pending") return cursor;
  // The MongoDB cursor applies the row limit. Fetch one record at a time so retained page bytes stay bounded.
  let bytes = 0;
  for (let i=0; i<limit && cursor.scanned<cursor.watermark; i++) {
    const doc = await tx.collection("iam_changes").findOne({ organisationId: row.organisationId,revision: cursor.scanned+1 });
    if (!doc) { cursor.outcome = "gap"; break; }
    const size = BSON.calculateObjectSize(doc);
    if (size > 65536) { cursor.outcome = "unproven"; break; }
    if (bytes+size > 65536) break;
    bytes += size;
    const change = decode("iam_changes",doc);
    if (change.previousRevision !== cursor.scanned) { cursor.outcome = "gap"; break; }
    cursor.scanned = change.revision;
    const result = relevant(row,change);
    if (result) { cursor.outcome = result; break; }
  }
  if (cursor.outcome === "pending" && cursor.scanned === cursor.watermark) cursor.outcome = "complete";
  const validated = decode("exec_continuity",cursor);
  if (!found) await tx.collection("exec_continuity").insertOne(validated);
  else if (!(await tx.collection("exec_continuity").replaceOne({ ...filter,...previous,pinHash },validated)).matchedCount) fail("conflict");
  return validated;
}
