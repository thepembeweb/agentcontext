import { groupLimits, validGroupMembership, type ResourceGroup, type AuditEvent } from "@agentcontext/domain";
import { writeMigrationEntry } from "./migration-writes";
import type { MigrationUndo, ResourceGroupRepository } from "@agentcontext/ports";

type GroupScope = Pick<AuditEvent, "workspaceId" | "organisationId">;

export class InMemoryResourceGroups implements ResourceGroupRepository {
  private readonly records = new Map<string, ResourceGroup>();
  constructor(private readonly transaction: (event: AuditEvent, apply: () => boolean) => Promise<boolean>) {}
  list(ws: string) { return Array.from(this.records.values()).filter(g => g.workspaceId === ws).map(g => structuredClone(g)); }
  save(next: ResourceGroup, event: AuditEvent, current: () => boolean) {
    const copy = structuredClone(next);
    const scope = { workspaceId: event.workspaceId, organisationId: event.organisationId };
    return this.transaction(event, () => {
      if (!current() || !this.canReplace(copy, scope)) return false;
      this.records.set(copy.id, copy);
      return true;
    });
  }
  canReplace(next: ResourceGroup, scope: GroupScope) {
    if (!next.id || !scope.workspaceId || !scope.organisationId || next.workspaceId !== scope.workspaceId ||
        next.organisationId !== scope.organisationId || !validGroupMembership(next.members) || !Number.isSafeInteger(next.revision)) return false;
    const old = this.records.get(next.id);
    if (!old) return next.revision === 1 && next.status === "active" && this.list(next.workspaceId).length < groupLimits.groups;
    return next.revision === old.revision + 1 && old.workspaceId === next.workspaceId && old.organisationId === next.organisationId &&
      old.status === "active" && (next.status === "active" || next.status === "archived");
  }
  canActivate(groups: ResourceGroup[], scope: GroupScope) {
    return new Set(groups.map(g => g.id)).size === groups.length &&
      groups.every(g => this.records.has(g.id) && g.status === "active" && this.canReplace(g, scope));
  }
  activate(groups: ResourceGroup[], scope: GroupScope, register: MigrationUndo) {
    if (!this.canActivate(groups, scope)) throw new Error("Invalid migration group replacement");
    for (const group of groups) writeMigrationEntry(register, this.records, group.id, structuredClone(group));
  }
}
