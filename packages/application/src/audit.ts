import {
  OrganisationRoles, Permissions, UserStatuses, WorkspaceRoles, WorkspaceTypes,
  type AuditEvent, type OrganisationRole, type Permission, type UserStatus, type WorkspaceRole, type WorkspaceType
} from "@agentcontext/domain";
import type { AuditEventRepository, Clock, IdGenerator } from "@agentcontext/ports";

export type AuditAction =
  | "login" | "logout" | "user:provision" | "user:update" | "password:change" | "password:reset" | "session:revoke"
  | "workspace:create" | "workspace:update" | "workspace:archive"
  | "membership:add" | "membership:update" | "membership:remove"
  | "resource-grant:add" | "resource-grant:remove" | "permission:deny" | "agent:create"
  | "knowledge-collection:create" | "knowledge-collection:update" | "knowledge-collection:archive"
  | "knowledge-document:create" | "knowledge-document:archive" | "knowledge-revision:create"
  | "quick-note:create" | "quick-note:update" | "quick-note:archive" | "quick-note:promote"
  | "connector:create" | "connector:update" | "connector:disable" | "connector:test"
  | "knowledge-source:create" | "knowledge-source:update" | "knowledge-source:sync"
  | "ingestion:start" | "ingestion:advance" | "ingestion:complete" | "ingestion:fail" | "ingestion:retry" | "ingestion:cancel"
  | "refinery:create" | "refinery:answer" | "refinery:assess" | "refinery:generate" | "refinery:edit" | "refinery:review" | "refinery:cancel";

export interface AuditInput {
  organisationId: string;
  workspaceId: string | null;
  actorId: string | null;
  action: AuditAction;
  resourceType: "authentication" | "user" | "session" | "workspace" | "membership" | "resource-grant" | "agent" | "permission"
    | "knowledge-collection" | "knowledge-document" | "knowledge-revision" | "quick-note" | "connector" | "knowledge-source" | "ingestion-job" | "refinement-session";
  resourceId: string | null;
  outcome: AuditEvent["outcome"];
  requestId: string;
  metadata?: {
    role?: WorkspaceRole; workspaceType?: WorkspaceType; permission?: Permission; reasonCode?: string;
    previousOrganisationRole?: OrganisationRole; organisationRole?: OrganisationRole;
    previousStatus?: UserStatus; status?: UserStatus;
  };
}

export class AuditService {
  constructor(
    private readonly repository: AuditEventRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator
  ) {}

  createEvent(input: AuditInput): AuditEvent {
    if (!input.organisationId || !input.requestId) throw new Error("Audit context is required");
    const metadata: AuditEvent["metadata"] = {};
    if (input.metadata?.role !== undefined) {
      if (!WorkspaceRoles.some((role) => role === input.metadata?.role)) throw new Error("Invalid audit role");
      metadata.role = input.metadata.role;
    }
    if (input.metadata?.workspaceType !== undefined) {
      if (!WorkspaceTypes.some((type) => type === input.metadata?.workspaceType)) throw new Error("Invalid audit workspace type");
      metadata.workspaceType = input.metadata.workspaceType;
    }
    if (input.metadata?.permission !== undefined) {
      if (!Permissions.some((permission) => permission === input.metadata?.permission)) throw new Error("Invalid audit permission");
      metadata.permission = input.metadata.permission;
    }
    if (input.metadata?.reasonCode !== undefined) {
      if (!/^[A-Z_]{1,64}$/.test(input.metadata.reasonCode)) throw new Error("Invalid audit reason code");
      metadata.reasonCode = input.metadata.reasonCode;
    }
    for (const key of ["previousOrganisationRole", "organisationRole"] as const) {
      const value = input.metadata?.[key];
      if (value !== undefined) {
        if (!OrganisationRoles.some((role) => role === value)) throw new Error("Invalid audit organisation role");
        metadata[key] = value;
      }
    }
    for (const key of ["previousStatus", "status"] as const) {
      const value = input.metadata?.[key];
      if (value !== undefined) {
        if (!UserStatuses.some((status) => status === value)) throw new Error("Invalid audit user status");
        metadata[key] = value;
      }
    }
    return {
      id: this.ids.next("audit"),
      organisationId: input.organisationId,
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      outcome: input.outcome,
      requestId: input.requestId,
      timestamp: this.clock.now().toISOString(),
      metadata
    };
  }

  async record(input: AuditInput): Promise<void> {
    await this.repository.append(this.createEvent(input));
  }
}
