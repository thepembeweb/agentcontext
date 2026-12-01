import type { AuditEvent, ResourceGroup } from "@agentcontext/domain";

/** Bound to one synchronous migration commit. Register the inverse before publishing each write. */
export type MigrationUndo = (undo: () => void) => void;

export interface ResourceGroupRepository {
  list(workspaceId: string): ResourceGroup[];
  save(next: ResourceGroup, event: AuditEvent, current: () => boolean): Promise<boolean>;
}
