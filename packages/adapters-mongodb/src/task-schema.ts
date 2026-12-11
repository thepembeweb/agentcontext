import { TimestampDto } from "@agentcontext/contracts/timestamp";
import { AgentTaskConfigurationDto, TriggerConsentDto, NotificationConversationDto, ConversationNotificationMessageDto,
  NotificationDeliveryDto, OccurrenceDto, TaskEvaluationDto, TaskNotificationDto, TaskRunDto, TriggerDto, TriggerIdDto,
  TriggerInputDto, ScheduleIntentDto, ArtifactDto, ArtifactVersionDto, ArtifactSourceDto, InvestigationProvenanceDto,
  ScoutProvenanceDto, TaskBackgroundConsentDto } from "@agentcontext/contracts";
import { CompositionSnapshotDto } from "@agentcontext/contracts/agent-composition";
import { artifactLimits, taskLimits, taskMetrics, triggerLimits, validStoredTrigger, type TriggerState } from "@agentcontext/domain";
import { z } from "zod";
import { fingerprint } from "./fingerprint";

const id = TriggerIdDto, time = TimestampDto, positive = TriggerDto.shape.revision;
const digest = ArtifactVersionDto.shape.digest;
const tenant = z.object({ schemaVersion: z.literal(1), organisationId: id, workspaceId: id }).strict();
const scoped = tenant.extend({ ownerId: id, generation: positive });
const triggerVersion = z.object({ version: positive, composition: CompositionSnapshotDto, input: TriggerInputDto,
  bindings: z.array(TriggerConsentDto).min(1).max(triggerLimits.bindings) }).strict();
const conditionState = z.object({ taskVersionId: id, previous: z.partialRecord(z.enum(taskMetrics), z.object({
  metric: z.enum(taskMetrics), value: z.number().finite(), evidence: TaskEvaluationDto.shape.evidence.element
}).strict()), definitive: z.enum(["match","no-match"]).nullable(), episodeId: id.nullable(), firstMatchAt: time.nullable(),
  lastEvaluationAt: time, lastIntentAt: time.nullable(), lastNotificationId: id.nullable() }).strict();
const intent = TaskNotificationDto.omit({ delivery: true, readAt: true });
const reservations = TaskRunDto.pick({ id: true, occurrenceId: true, taskVersionId: true, source: true, dueAt: true, createdAt: true });
const taskState = z.object({ id, backgroundConsent: TaskBackgroundConsentDto.optional(), creationKey: id, activatedOnCreate: z.boolean(), draft: z.boolean(), unfulfilled: z.boolean(),
  versions: z.array(z.object({ configuration: AgentTaskConfigurationDto, createdAt: time }).strict()).min(1).max(taskLimits.versions),
  runs: z.array(reservations).max(taskLimits.runs), cancelling: z.array(id).max(taskLimits.runs), settled: z.array(id).max(taskLimits.runs),
  monitoring: z.object({ states: z.record(id,conditionState), evaluations: z.record(id,TaskEvaluationDto),
    intents: z.array(intent).max(taskLimits.runs) }).strict().optional() }).strict();
export const triggerAggregate = z.object({
  definition: TriggerDto.omit({ input: true, scoutConfigured: true, scoutVersion: true }),
  versions: z.array(triggerVersion).min(1).max(triggerLimits.versions),
  occurrences: z.array(OccurrenceDto.extend({ key: z.string().min(1).max(1024) })).max(triggerLimits.occurrences),
  scheduleHistory: z.object({ knownFrom: time, phases: z.array(z.object({ version: positive, firstDue: time, closedAt: time.nullable() })
    .strict()).max(triggerLimits.occurrences) }).strict().optional(), task: taskState.optional()
}).strict();
export function confirmationIdentity(id: string, creationKey?: string) {
  return fingerprint(creationKey === undefined ? ["trigger",id] : ["task-confirmation",creationKey]);
}
export const taskSchemas = {
  task_triggers: scoped.extend({ id, revision: positive, confirmation: digest, value: triggerAggregate,
    authorityFence: z.boolean().optional() }).refine(r => {
    const t = r.value.definition;
    return t.organisationId === r.organisationId && t.workspaceId === r.workspaceId && t.ownerId === r.ownerId &&
      t.principalId === r.ownerId && t.generation === r.generation && t.id === r.id && t.revision === r.revision &&
      r.confirmation === confirmationIdentity(t.id,r.value.task?.creationKey) &&
      validStoredTrigger(r.value as TriggerState);
  }),
  task_schedules: tenant.extend({ id, incarnation: digest, desired: ScheduleIntentDto, observedRevision: positive.nullable(), nextCheckAt: time,
    claimEpoch: z.number().int().nonnegative().safe(), invalidations: z.number().int().nonnegative().safe(), claimUntil: time.nullable(),
    failures: z.number().int().min(0).max(20) }).refine(r => r.id === r.desired.id &&
      r.organisationId === r.desired.organisationId && r.workspaceId === r.desired.workspaceId),
  task_deliveries: scoped.extend({ id, revision: positive, delivery: NotificationDeliveryDto, readAt: time.nullable(),
    expiresAt: time.optional(), dueAt: time.optional() })
    .refine(r => r.id === r.delivery.notificationId && (r.dueAt === undefined || !!r.expiresAt && r.dueAt <= r.expiresAt)),
  task_conversations: scoped.extend({ id, value: NotificationConversationDto, deleted: z.boolean(),
    publicationFence: positive.optional() }).refine(r =>
    r.id === r.value.id && r.ownerId === r.value.ownerId && r.workspaceId === r.value.workspaceId && r.organisationId === r.value.organisationId),
  task_messages: scoped.extend({ id, published: z.boolean(), value: ConversationNotificationMessageDto.omit({ notification: true }) })
    .refine(r => r.value.notificationId === r.id),
  task_artifacts: scoped.extend({ id, value: ArtifactDto.omit({ latestEligibleCapture: true, latestEligibleMode: true }),
    versions: z.array(ArtifactVersionDto.extend({ storageRef: z.string().max(180), fingerprint: digest, source: ArtifactSourceDto,
      provenance: z.union([InvestigationProvenanceDto, ScoutProvenanceDto]) })).max(artifactLimits.versions) }).refine(r =>
    r.value.id === r.id && r.value.organisationId === r.organisationId && r.value.workspaceId === r.workspaceId &&
    r.value.generation === r.generation && r.value.ownerId === r.ownerId && r.versions.length === r.value.latestVersion &&
    r.versions.every((v,i) => v.artifactId === r.id && v.version === i+1 && v.parentVersion === (i || null) &&
      v.createdBy === r.ownerId && v.provenance.principalId === r.ownerId && fingerprint(v.source) === fingerprint(v.provenance.source) &&
      r.id === "artifact-" + fingerprint([{ organisationId: r.organisationId,workspaceId: r.workspaceId,ownerId: r.ownerId,generation: r.generation },v.source]) &&
      v.fingerprint === fingerprint([r.id,v.digest,v.provenance]) &&
      v.storageRef === r.id + "/" + v.version && v.schema === r.value.kind && v.schema === v.source.kind)),
  task_artifact_receipts: scoped.extend({ id: digest, fingerprint: digest, artifactId: id, version: positive }),
  task_uploads: scoped.extend({ id: digest, ref: ArtifactVersionDto.pick({ artifactId: true, version: true, size: true, digest: true })
    .extend({ storageRef: z.string().max(180) }), epoch: positive, phase: z.enum(["uploading","ready","referenced","collecting","cleaned"]),
    checkAt: time.nullable() }).refine(r => (r.phase === "referenced") === (r.checkAt === null) &&
      r.ref.storageRef === r.ref.artifactId + "/" + r.ref.version && r.id === fingerprint(r.ref))
};
const owner = ["organisationId","workspaceId","ownerId","generation"];
function index(collection: keyof typeof taskSchemas, name: string, keys: string[], unique = true) {
  return { collection, name, keys, unique };
}
export const taskDeliveryIndexes = [index("task_deliveries","due_task_delivery",["dueAt","id"],false)];
export const taskIndexes = [
  index("task_triggers","trigger_identity",["organisationId","workspaceId","id"]),
  index("task_triggers","owner_confirmation",[...owner,"confirmation"]),
  index("task_schedules","desired_schedule",["organisationId","workspaceId","id"]),
  index("task_schedules","due_schedule",["nextCheckAt","id"],false),
  index("task_triggers","terminal_task_history",[...owner,"value.definition.status","id","value.definition.updatedAt"],false),
  index("task_deliveries","recipient_notification",[...owner,"id"]),
  index("task_conversations","private_conversation",[...owner,"id"]),
  index("task_messages","notification_message",[...owner,"id"]),
  index("task_artifacts","owned_artifact",[...owner,"id"]),
  index("task_artifact_receipts","capture_receipt",[...owner,"id"]),
  index("task_uploads","upload_identity",[...owner,"id"]),
  index("task_uploads","upload_cleanup_due",[...owner,"checkAt","id"],false)
];
