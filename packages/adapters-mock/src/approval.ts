import { canTransitionApproval, validApprovalRecord, maxWorkspaceApprovals, type AuditEvent, type HumanApproval } from "@agentcontext/domain";
import type { ApprovalRepository } from "@agentcontext/ports";

export class InMemoryApprovals implements ApprovalRepository {
  private readonly records = new Map<string, Map<string, HumanApproval>>();
  constructor(private readonly transaction: (event: AuditEvent, apply: () => boolean, committed?: () => undefined) => Promise<boolean>) {}

  list(org: string, workspace: string, generation: number) {
    return Array.from(this.records.get(JSON.stringify([org, workspace, generation]))?.values() ?? [], row => structuredClone(row));
  }

  commit(next: HumanApproval, expectedRevision: number, event: AuditEvent, guard: () => boolean, committed?: () => undefined) {
    const row = structuredClone(next);
    const b = row.binding;
    const key = JSON.stringify([b.organisationId, b.workspaceId, b.generation]);
    return this.transaction(event, () => {
      const rows = this.records.get(key) ?? new Map<string, HumanApproval>();
      const old = rows.get(row.id);
      if (!validApprovalRecord(row) || event.organisationId !== b.organisationId || event.workspaceId !== b.workspaceId || event.resourceId !== row.id ||
          event.action !== "approval:" + row.status || (old?.revision ?? 0) !== expectedRevision ||
          row.revision !== expectedRevision + 1 || !Number.isSafeInteger(row.revision)) return false;
      if (old) {
        if (!canTransitionApproval(old.status, row.status) || old.epoch !== row.epoch || old.minimumRole !== row.minimumRole ||
            old.expiresAt !== row.expiresAt || old.createdAt !== row.createdAt || JSON.stringify(old.binding) !== JSON.stringify(b) ||
            (old.resolution && JSON.stringify(old.resolution) !== JSON.stringify(row.resolution))) return false;
      } else if (row.status !== "pending" || rows.size >= maxWorkspaceApprovals ||
          [...rows.values()].some(r => r.binding.executionId === b.executionId && r.binding.invocationId === b.invocationId)) return false;
      if (!guard()) return false;
      rows.set(row.id, row);
      this.records.set(key, rows);
      return true;
    }, committed);
  }
}
