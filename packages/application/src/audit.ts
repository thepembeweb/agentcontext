import {
  safeContent, reportFormats, type ReportFormat, toolPolicyEffects, toolPolicyReasons, type ToolPolicyDecision, type ToolPolicyEffect, ConnectorAccessModes, OrganisationRoles, Permissions, PublicationPolicies, UserStatuses, WorkspaceRoles, WorkspaceTypes,
  type AuditEvent, type ConnectorAccessMode, type OrganisationRole, type Permission, type PublicationPolicy, type UserStatus, type WorkspaceRole, type WorkspaceType
} from "@agentcontext/domain";
import { ExecutionStatuses, traceStages } from "@agentcontext/domain/execution";
import type { ExecutionStatus } from "@agentcontext/domain/execution";
import type { VersionedReference } from "@agentcontext/domain";
import type { AuditEventRepository, Clock, IdGenerator } from "@agentcontext/ports";

export type AuditAction =
  | "login" | "logout" | "user:provision" | "user:update" | "password:change" | "password:reset" | "session:revoke"
  | "workspace:create" | "workspace:update" | "workspace:archive" | "organisation:connector-policy:update"
  | "resource-group:create" | "resource-group:edit" | "resource-group:archive"
  | "connector-migration:assess" | "connector-migration:commit" | "connector-migration:cancel" | "connector-migration:reject"
  | "organisation:publication-policy:update" | "workspace:publication-policy:update"
  | "publication:submit" | "publication:changes-requested" | "publication:approve" | "publication:approval:invalidate"
  | "publication:publish" | "publication:archive" | "publication:review-authorize" | "publication:review-revoke"
  | "membership:add" | "membership:update" | "membership:remove"
  | "agent:version" | "agent:lifecycle" | "agent:personal-skill" | "skill:version"
  | "resource-grant:add" | "resource-grant:remove" | "permission:deny" | "agent:create"
  | "knowledge-collection:create" | "knowledge-collection:update" | "knowledge-collection:archive"
  | "knowledge-document:create" | "knowledge-document:archive" | "knowledge-revision:create"
  | "quick-note:create" | "quick-note:update" | "quick-note:archive" | "quick-note:promote"
  | "connector:credential:revoke" | "connector:delegation:create" | "connector:delegation:revoke" | "connector:consent:create" | "connector:consent:revoke"
  | "connector:create" | "connector:update" | "connector:disable" | "connector:test" | "connector:share:update"
  | "knowledge-source:create" | "knowledge-source:update" | "knowledge-source:sync"
  | "ingestion:start" | "ingestion:advance" | "ingestion:complete" | "ingestion:fail" | "ingestion:retry" | "ingestion:cancel"
  | "refinery:create" | "refinery:answer" | "refinery:assess" | "refinery:generate" | "refinery:edit" | "refinery:review" | "refinery:convert" | "refinery:cancel"
  | "agent-evaluation:dataset" | "agent-evaluation:version" | "agent-evaluation:submit" | "agent-evaluation:complete"
  | "agent-evaluation:processing" | "agent-evaluation:compare" | "agent-evaluation:access"
  | "evaluation:dataset:create" | "evaluation:dataset:update" | "evaluation:run"
  | `scout:${"configure" | "observe" | "open" | "recover" | "report" | "handoff" | "intent" | "deny"}`
  | `trigger:${"create" | "version" | "pause" | "resume" | "cancel" | "due" | "dispatch" | "duplicate" | "blocked" | "skip"}`
  | `task:${"create" | "activate" | "version" | "pause" | "resume" | "cancel" | "due" | "run-now" | "webhook" | "dispatch" | "blocked" | "skip" | "settle" | "complete" | "deny"}`
  | `notification:${"attempt" | "defer" | "deliver" | "failure" | "deny" | "read" | "conversation_create" | "conversation_delete"}`
  | `artifact:${"create" | "version" | "duplicate" | "archive" | "export" | "deny" | "storage"}`
  | "execution:create" | "execution:transition" | "execution:cancel"
  | `approval:${import("@agentcontext/domain").ApprovalStatus}`
  | "tool-policy:retire" | "tool-policy:create" | "tool-policy:update" | "tool-policy:disable" | "tool-policy:enable"
  | "tool:write" | "tool:reconcile"
  | "tool:dispatch" | "tool:issue" | "tool:result" | "tool:retrieve";

export const policyAuditStages = traceStages;
export type PolicyAuditStage = typeof policyAuditStages[number];

export interface AuditInput {
  organisationId: string;
  workspaceId: string | null;
  actorId: string | null;
  action: AuditAction;
  resourceType: "authentication" | "user" | "session" | "workspace" | "membership" | "resource-grant" | "agent" | "permission" | "organisation"
    | "knowledge-collection" | "knowledge-document" | "knowledge-revision" | "quick-note" | "connector" | "knowledge-source" | "ingestion-job" | "refinement-session" | "publication-review" | "publication"
    | "evaluation-dataset" | "evaluation-run" | "execution" | "tool" | "skill" | "tool-policy" | "approval" | "trigger" | "scout" | "artifact" | "task" | "task-notification";
  resourceId: string | null;
  outcome: AuditEvent["outcome"];
  requestId: string;
  metadata?: {
    skillId?: string; skillVersion?: number; selectionRevision?: number;
    templateId?: string; templateVersion?: number; profileVersionId?: string; profileVersion?: number;
    exportFormat?: ReportFormat;
    role?: WorkspaceRole; workspaceType?: WorkspaceType; permission?: Permission; reasonCode?: string;
    previousConnectorAccessMode?: ConnectorAccessMode; connectorAccessMode?: ConnectorAccessMode;
    previousAllowIndependentConnectors?: boolean; allowIndependentConnectors?: boolean; allowIndependentJiraTaskCreation?: boolean;
    previousRequireIndependentReview?: boolean; requireIndependentReview?: boolean;
    previousPublicationPolicy?: PublicationPolicy; publicationPolicy?: PublicationPolicy;
    reviewerId?: string; authorId?: string; revisionId?: string; reviewPolicy?: PublicationPolicy; selfApproval?: boolean;
    connectorShareStatus?: "active" | "revoked"; connectorShareRevision?: number; connectorShareResourceCount?: number; connectorAccessRevision?: number;
    previousOrganisationRole?: OrganisationRole; organisationRole?: OrganisationRole;
    previousStatus?: UserStatus; status?: UserStatus;
    datasetId?: string; datasetVersion?: number; executionStatus?: ExecutionStatus; correlationId?: string;
    evaluatorVersion?: 1 | 2; approvalRevision?: number; requesterId?: string;
    policyStage?: PolicyAuditStage; policyReason?: ToolPolicyDecision["reason"]; policyEvaluatedAt?: number;
    operationKey?: string; approvalId?: string; effectId?: string;
    taskRunId?: string; triggerId?: string; occurrenceId?: string; executionId?: string;
    notificationId?: string; conditionVerdict?: import("@agentcontext/domain").TaskEvaluation["verdict"]; conditionEpisodeId?: string;
    conditionTransition?: import("@agentcontext/domain").TaskEvaluation["transition"];
    taskGeneration?: number; taskRevision?: number; taskStatus?: import("@agentcontext/domain").TaskStatus;
    invocationId?: string; attemptId?: string; toolVersion?: number; policyEpoch?: number; policyRevision?: number; policyId?: string; policyEffect?: ToolPolicyEffect; toolId?: string;
  };
}

export class AuditService {
  constructor(
    private readonly repository: AuditEventRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly observed?: (event: AuditEvent) => void
  ) {}

  createEvent(input: AuditInput): AuditEvent {
    if (!input.organisationId || !input.requestId) throw new Error("Audit context is required");
    const metadata: AuditEvent["metadata"] = {};
    if (input.metadata?.exportFormat !== undefined) {
      if (!reportFormats.includes(input.metadata.exportFormat)) throw new Error("Invalid report format");
      metadata.exportFormat = input.metadata.exportFormat;
    }
    if (input.metadata?.role !== undefined) {
      if (!WorkspaceRoles.some((role) => role === input.metadata?.role)) throw new Error("Invalid audit role");
      metadata.role = input.metadata.role;
    }
    if (input.metadata?.workspaceType !== undefined) {
      if (!WorkspaceTypes.some((type) => type === input.metadata?.workspaceType)) throw new Error("Invalid audit workspace type");
      metadata.workspaceType = input.metadata.workspaceType;
    }
    for (const key of ["previousConnectorAccessMode", "connectorAccessMode"] as const) {
      const value = input.metadata?.[key];
      if (value !== undefined) {
        if (!ConnectorAccessModes.some((mode) => mode === value)) throw new Error("Invalid audit connector access mode");
        metadata[key] = value;
      }
    }
    for (const key of ["previousRequireIndependentReview", "requireIndependentReview"] as const) {
      const value = input.metadata?.[key];
      if (value !== undefined) {
        if (typeof value !== "boolean") throw new Error("Invalid audit publication restriction");
        metadata[key] = value;
      }
    }
    for (const key of ["previousPublicationPolicy", "publicationPolicy"] as const) {
      const value = input.metadata?.[key];
      if (value !== undefined) {
        if (!PublicationPolicies.some((policy) => policy === value)) throw new Error("Invalid audit publication policy");
        metadata[key] = value;
      }
    }
    if (input.metadata?.reviewPolicy !== undefined) {
      if (!PublicationPolicies.some((policy) => policy === input.metadata?.reviewPolicy)) throw new Error("Invalid review policy");
      metadata.reviewPolicy = input.metadata.reviewPolicy;
    }
    for (const key of ["reviewerId", "authorId", "revisionId"] as const) {
      const value = input.metadata?.[key];
      if (value !== undefined) {
        if (!/^[a-zA-Z0-9_.:-]{1,128}$/u.test(value)) throw new Error("Invalid publication audit identifier");
        metadata[key] = value;
      }
    }
    if (input.metadata?.selfApproval !== undefined) {
      if (typeof input.metadata.selfApproval !== "boolean") throw new Error("Invalid publication audit flag");
      metadata.selfApproval = input.metadata.selfApproval;
    }
    for (const key of ["previousAllowIndependentConnectors", "allowIndependentConnectors", "allowIndependentJiraTaskCreation"] as const) {
      const value = input.metadata?.[key];
      if (value !== undefined) {
        if (typeof value !== "boolean") throw new Error("Invalid audit connector policy");
        metadata[key] = value;
      }
    }
    if (input.metadata?.permission !== undefined) {
      if (!Permissions.some((permission) => permission === input.metadata?.permission)) throw new Error("Invalid audit permission");
      metadata.permission = input.metadata.permission;
    }
    if (input.metadata?.connectorShareStatus !== undefined) {
      if (input.metadata.connectorShareStatus !== "active" && input.metadata.connectorShareStatus !== "revoked") throw new Error("Invalid share status");
      metadata.connectorShareStatus = input.metadata.connectorShareStatus;
    }
    for (const key of ["connectorShareRevision", "connectorShareResourceCount", "connectorAccessRevision"] as const) {
      const value = input.metadata?.[key];
      if (value !== undefined) {
        if (!Number.isSafeInteger(value) || value < (key === "connectorShareResourceCount" ? 0 : 1)) throw new Error("Invalid share metadata");
        metadata[key] = value;
      }
    }
    if (input.metadata?.reasonCode !== undefined) {
      if (!/^[A-Z_]{1,64}$/.test(input.metadata.reasonCode)) throw new Error("Invalid audit reason code");
      metadata.reasonCode = input.metadata.reasonCode;
      if (["INPUT_REJECTED", "TOOL_PAYLOAD_BLOCKED", "OUTPUT_WITHHELD", "UNTRUSTED_INSTRUCTION_FLAGGED"].includes(input.metadata.reasonCode)) {
        metadata.guardrailVersion = 1;
      }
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
    if (input.metadata?.datasetId !== undefined) {
      if (!/^[a-zA-Z0-9_.:-]{1,128}$/u.test(input.metadata.datasetId)) throw new Error("Invalid evaluation audit dataset");
      metadata.datasetId = input.metadata.datasetId;
    }
    if (input.metadata?.evaluatorVersion === 1 || input.metadata?.evaluatorVersion === 2) metadata.evaluatorVersion = input.metadata.evaluatorVersion;
    if (input.metadata?.datasetVersion !== undefined) {
      if (!Number.isSafeInteger(input.metadata.datasetVersion) || input.metadata.datasetVersion < 1) throw new Error("Invalid evaluation audit version");
      metadata.datasetVersion = input.metadata.datasetVersion;
    }
    if (input.metadata?.executionStatus !== undefined) {
      if (!ExecutionStatuses.some((status) => status === input.metadata?.executionStatus)) throw new Error("Invalid execution audit status");
      metadata.executionStatus = input.metadata.executionStatus;
    }
    for (const key of ["taskRunId", "triggerId", "occurrenceId", "executionId", "notificationId", "conditionEpisodeId"] as const) {
      const value = input.metadata?.[key];
      if (value !== undefined) {
        if (!/^[A-Za-z0-9_-]{1,128}$/u.test(value)) throw new Error("Invalid task reference");
        metadata[key] = value;
      }
    }
    if (input.metadata?.conditionVerdict) metadata.conditionVerdict = input.metadata.conditionVerdict;
    if (input.metadata?.conditionTransition) metadata.conditionTransition = input.metadata.conditionTransition;
    for (const key of ["taskGeneration", "taskRevision"] as const) {
      const value = input.metadata?.[key];
      if (value !== undefined) {
        if (!Number.isSafeInteger(value) || value < 1) throw new Error("Invalid task revision");
        metadata[key] = value;
      }
    }
    if (input.metadata?.taskStatus) metadata.taskStatus = input.metadata.taskStatus;
    if (input.metadata?.effectId !== undefined) {
      if (!/^synthetic-jira-issue-[1-9][0-9]{0,14}$/u.test(input.metadata.effectId)) throw new Error("Invalid synthetic effect reference");
      metadata.effectId = input.metadata.effectId;
    }
    if (input.metadata?.operationKey !== undefined) {
      if (!/^[a-f0-9]{64}$/u.test(input.metadata.operationKey)) throw new Error("Invalid provider operation key");
      metadata.operationKey = input.metadata.operationKey;
    }
    if (input.metadata?.approvalId !== undefined) {
      if (!/^[a-zA-Z0-9_.:-]{1,128}$/u.test(input.metadata.approvalId)) throw new Error("Invalid approval identity");
      metadata.approvalId = input.metadata.approvalId;
    }
    for (const key of ["invocationId", "attemptId"] as const) {
      const value = input.metadata?.[key];
      if (value !== undefined) {
        if (!(key === "invocationId" ? /^[a-f0-9]{64}$/u : /^[a-f0-9]{64}:a[1-9][0-9]*$/u).test(value)) throw new Error("Invalid tool correlation");
        metadata[key] = value;
      }
    }
    for (const key of ["policyEpoch", "policyRevision", "approvalRevision", "skillVersion", "selectionRevision", "templateVersion", "profileVersion"] as const) {
      const value = input.metadata?.[key];
      if (value !== undefined) {
        if (!Number.isSafeInteger(value) || value < (key === "policyEpoch" ? 0 : 1)) throw new Error("Invalid policy revision");
        metadata[key] = value;
      }
    }
    for (const key of ["policyId", "toolId", "requesterId", "skillId", "templateId", "profileVersionId"] as const) {
      const id = input.metadata?.[key];
      if (id !== undefined) {
        if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(id)) throw new Error("Invalid audit identifier");
        metadata[key] = id;
      }
    }
    if (input.metadata?.policyStage !== undefined) {
      if (!policyAuditStages.includes(input.metadata.policyStage)) throw new Error("Invalid policy audit stage");
      metadata.policyStage = input.metadata.policyStage;
    }
    if (input.metadata?.policyReason !== undefined) {
      if (!toolPolicyReasons.includes(input.metadata.policyReason)) throw new Error("Invalid policy decision reason");
      metadata.policyReason = input.metadata.policyReason;
    }
    if (input.metadata?.policyEvaluatedAt !== undefined) {
      if (!Number.isSafeInteger(input.metadata.policyEvaluatedAt) || input.metadata.policyEvaluatedAt < 0) throw new Error("Invalid policy decision time");
      metadata.policyEvaluatedAt = input.metadata.policyEvaluatedAt;
    }
    if (input.metadata?.policyEffect !== undefined) {
      if (!toolPolicyEffects.includes(input.metadata.policyEffect)) throw new Error("Invalid audit policy effect");
      metadata.policyEffect = input.metadata.policyEffect;
    }
    if (input.metadata?.toolVersion !== undefined) {
      if (!Number.isSafeInteger(input.metadata.toolVersion) || input.metadata.toolVersion < 1) throw new Error("Invalid tool version");
      metadata.toolVersion = input.metadata.toolVersion;
    }
    if (input.metadata?.correlationId !== undefined) {
      if (!/^[a-zA-Z0-9_.:-]{1,128}$/u.test(input.metadata.correlationId)) throw new Error("Invalid execution correlation ID");
      metadata.correlationId = input.metadata.correlationId;
    }
    if (!safeContent(metadata, 4096)) throw new Error("Invalid audit metadata");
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

  async skillVersionEvent(organisationId: string, workspaceId: string, actorId: string, skill: VersionedReference) {
    const events = await this.repository.listByOrganisation(organisationId);
    return events.find(e =>
      e.workspaceId === workspaceId && e.actorId === actorId &&
      e.action === "skill:version" && e.outcome === "success" &&
      e.resourceType === "skill" && e.resourceId === skill.id &&
      e.metadata.skillId === skill.id && e.metadata.skillVersion === skill.version
    );
  }

  async record(input: AuditInput): Promise<void> {
    const event = this.createEvent(input);
    await this.repository.append(event);
    try { this.observed?.(event); } catch { /* A telemetry failure cannot undo an appended audit. */ }
  }
}
