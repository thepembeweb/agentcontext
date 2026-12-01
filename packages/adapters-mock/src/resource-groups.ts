import { groupLimits, type ResourceGroup, type AuditEvent } from "@agentcontext/domain";
import { writeMigrationEntry } from "./migration-writes";
import type { MigrationUndo, ResourceGroupRepository } from "@agentcontext/ports";

export class InMemoryResourceGroups implements ResourceGroupRepository {
  private readonly records = new Map<string, ResourceGroup>();
  constructor(private readonly transaction: (event: AuditEvent, apply: () => boolean) => Promise<boolean>) {}
  list(ws: string) { return Array.from(this.records.values()).filter(g => g.workspaceId === ws).map(g => structuredClone(g)); }
  save(next: ResourceGroup, event: AuditEvent, current: () => boolean) {
    const copy = structuredClone(next);
    return this.transaction(event, () => {
      if (!current() || !this.canReplace(copy)) return false;
      this.records.set(copy.id, copy);
      return true;
    });
  }
  canReplace(next: ResourceGroup) {
    const old = this.records.get(next.id);
    return next.revision === (old?.revision ?? 0) + 1 && next.members.length <= groupLimits.members &&
      (old ? old.workspaceId === next.workspaceId && old.organisationId === next.organisationId && old.status === "active" :
        this.list(next.workspaceId).length < groupLimits.groups);
  }
  /** Called inside the platform transaction after every replacement passes canReplace. */
  activate(groups: ResourceGroup[], register: MigrationUndo) { for (const group of groups) writeMigrationEntry(register,this.records,group.id,group); }
}
