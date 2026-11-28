import { maxWorkspaceToolPolicies, type AuditEvent, type ToolPermissionPolicy } from "@agentcontext/domain";
import type { ToolPolicyRepository } from "@agentcontext/ports";

interface PolicySet { epoch: number; rows: Map<string, ToolPermissionPolicy> }
export class InMemoryToolPolicies implements ToolPolicyRepository {
  private readonly sets = new Map<string, PolicySet>();
  constructor(private readonly transaction: (audit: AuditEvent, apply: () => boolean) => Promise<boolean>) {}
  epoch(org: string, workspace: string) { return this.sets.get(JSON.stringify([org, workspace]))?.epoch ?? 0; }
  policies(org: string, workspace: string) {
    return Array.from(this.sets.get(JSON.stringify([org, workspace]))?.rows.values() ?? [], p => structuredClone(p));
  }
  commit(policy: ToolPermissionPolicy, expectedEpoch: number, expectedRevision: number, event: AuditEvent, current: () => boolean) {
    const next = structuredClone(policy);
    const key = JSON.stringify([next.organisationId, next.workspaceId]);
    return this.transaction(event, () => {
      const set = this.sets.get(key) ?? { epoch: 0, rows: new Map<string, ToolPermissionPolicy>() };
      if (set.epoch !== expectedEpoch || !Number.isSafeInteger(set.epoch + 1) ||
          (set.rows.get(next.id)?.revision ?? 0) !== expectedRevision ||
          next.revision !== expectedRevision + 1 || !Number.isSafeInteger(next.revision) ||
          (expectedRevision === 0 && set.rows.size >= maxWorkspaceToolPolicies) ||
          event.resourceId !== next.id || event.workspaceId !== next.workspaceId || event.organisationId !== next.organisationId ||
          !current()) return false;
      set.rows.set(next.id, next);
      set.epoch++;
      this.sets.set(key, set);
      return true;
    });
  }
}
