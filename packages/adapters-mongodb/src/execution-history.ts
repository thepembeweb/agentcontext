import { permitsCredential,type CompositionSnapshot,type Organisation } from "@agentcontext/domain";
import { BSON } from "mongodb";
import { IamState } from "./iam-state";
import { fail } from "./errors";
import { decode, fingerprint, type Row } from "./schema";
import { executionScope, type ExecutionRow } from "./execution-unit";
import type { TransactionContext } from "./transaction";


function pinOf(row: ExecutionRow) {
  return fingerprint([row.organisationId,row.workspaceId,row.principalId,row.sessionId,row.executionId,row.simulationGeneration,
    ...(row.value.background ? [row.value.background] : []),"agent:execute",row.authorityRevision,row.authorityRole,row.authorityUntil,row.dependencyPin,row.value.compositionSnapshot]);
}
type AuthoritySubject = Pick<ExecutionRow,"workspaceId"|"principalId"|"sessionId"|"authorityRole"> & {
  value: { compositionSnapshot: CompositionSnapshot; agentProfileId: string };
};
function relevant(row: AuthoritySubject, change: Row<"iam_changes">, background: boolean): "interrupted" | "unproven" | null {
  if (change.workspaceId && change.workspaceId !== row.workspaceId || change.principalId && change.principalId !== row.principalId ||
      change.sessionId && change.sessionId !== row.sessionId || change.subjectRole && change.subjectRole !== row.authorityRole) return null;
  if (change.grantEffect) {
    const snapshot = row.value.compositionSnapshot;
    const needed = change.resourceType === "agent" && change.resourceId === row.value.agentProfileId && change.actions.some(a => a === "agent:execute" || a === "agent:read") ||
      change.resourceType === "skill" && snapshot.skills.some(s => s.id === change.resourceId) && change.actions.includes("skill:read") ||
      change.resourceType === "tool" && snapshot.tools.some(t => t.tool.id === change.resourceId) && change.actions.some(a => a === "tool:execute" || a === "tool:read") ||
      change.resourceType === "connector" && snapshot.connectorBindings.some(c => c.connectorId === change.resourceId) && change.actions.includes("connector:read");
    if (!needed) return null;
    if (change.operation === "resource-grant:add" && change.grantEffect === "deny" &&
        (!change.grantExpiresAt || Date.parse(change.grantExpiresAt) > Date.parse(change.timestamp))) return "interrupted";
    // Prior effective grants may have provided an alternative allow.
    return change.operation === "resource-grant:remove" && change.grantEffect === "allow" ? "unproven" : null;
  }
  if (background && ["session:revoke","password:change","password:reset"].includes(change.operation)) return null;
  if (["membership:remove","workspace:archive","session:revoke","password:change","password:reset"].includes(change.operation)) return "interrupted";
  if (change.connectorPolicyChange) {
    if (!row.value.compositionSnapshot.connectorBindings.length) return null;
    if (row.value.compositionSnapshot.graph.id === "graph-workflow") {
      const permits = (policy: Organisation["connectorPolicy"]) =>
        permitsCredential(policy,"jira","atlassian-integration",false) && policy.restrictions?.allowWrites !== false;
      return permits(change.connectorPolicyChange.previous) && !permits(change.connectorPolicyChange.next) ? "interrupted" : null;
    }
  }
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
  const page = await readAuthorityInterval(tx,row.organisationId,cursor.scanned,cursor.watermark,limit,change => relevant(row,change,!!row.value.background));
  cursor.scanned = page.scanned;
  cursor.outcome = page.outcome;
  const validated = decode("exec_continuity",cursor);
  if (!found) await tx.collection("exec_continuity").insertOne({ ...validated });
  else if (!(await tx.collection("exec_continuity").replaceOne({ ...filter,...previous,pinHash },validated)).matchedCount) fail("conflict");
  return validated;
}
/** Consent continuity uses the same resource and principal classifier as execution recovery. */
export async function taskConsentContinuity(tx: TransactionContext, actor: import("./schema").Attribution,
  compositionSnapshot: CompositionSnapshot, authorityRole: ExecutionRow["authorityRole"], start: number, end: number) {
  const subject = { ...actor,authorityRole,value: { compositionSnapshot, agentProfileId: compositionSnapshot.agentProfileId } };
  const result = await readAuthorityInterval(tx,actor.organisationId,start,end,64,change => relevant(subject,change,true));
  return result.outcome === "complete";
}

/** Internal consumer supplies a server-owned interval and dependency classifier. Every raw revision is visited in order. */
export async function readAuthorityInterval(tx: TransactionContext,organisationId: string,start: number,watermark: number,limit: number,
  classify: (change: Row<"iam_changes">) => "interrupted" | "unproven" | null) {
  if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(watermark) || watermark < start ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 64) fail("invalid_input");
  let scanned = start, bytes = 0;
  for (let i=0; i<limit && scanned<watermark; i++) {
    const doc = await tx.collection("iam_changes").findOne({ organisationId,revision: scanned+1 });
    if (!doc) return { scanned,outcome: "gap" } as const;
    const size = BSON.calculateObjectSize(doc);
    if (size > 65536) return { scanned,outcome: "unproven" } as const;
    if (bytes+size > 65536) break;
    bytes += size;
    const change = decode("iam_changes",doc);
    if (change.previousRevision !== scanned) return { scanned,outcome: "gap" } as const;
    scanned = change.revision;
    const outcome = classify(change);
    if (outcome) return { scanned,outcome };
  }
  return { scanned,outcome: scanned === watermark ? "complete" as const : "pending" as const };
}
