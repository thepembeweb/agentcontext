import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { triggerLimits, triggerStatuses, triggerReasons, occurrenceStatuses } from "@agentcontext/domain";
import { LambdaMonitoringDto } from "./lambda-scout";
import { InvestigationInputDto } from "./investigation";
import { ConnectorGrantTargetDto } from "./connector-governance";
export const TriggerIdDto = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const revision = z.number().int().positive().safe();
const instant = TimestampDto;
export const IanaTimeZoneDto = z.string().min(1).max(80).refine(value => {
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return !/^[+-]/u.test(value); } catch { return false; }
});
export const LocalMinuteDto = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
export const TriggerScheduleDto = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("webhook") }).strict(),
  z.object({ kind: z.literal("once"), at: instant }).strict(),
  z.object({ kind: z.literal("interval"), minutes: z.union([z.literal(15), z.literal(60)]) }).strict(),
  z.object({ kind: z.literal("calendar"), timeZone: IanaTimeZoneDto, localTime: LocalMinuteDto,
    weekday: z.union([z.number().int().min(0).max(6), z.literal("weekdays")]).optional() }).strict()
]);
export const TriggerConsentDto = ConnectorGrantTargetDto.extend({
  connectorId: TriggerIdDto, consentId: TriggerIdDto, credentialVersion: revision, delegationId: TriggerIdDto.nullable()
});
export const TriggerBindingDto = z.object({ agentProfileId: TriggerIdDto, agentProfileVersionId: TriggerIdDto,
  selectionRevision: z.number().int().nonnegative().safe(), consentIds: z.array(TriggerIdDto).min(1).max(triggerLimits.bindings)
    .refine(ids => new Set(ids).size === ids.length) }).strict();
const monitoringTrigger = TriggerBindingDto.extend({ schedule: TriggerScheduleDto, monitoring: LambdaMonitoringDto });
export const InvestigationTriggerInputDto = TriggerBindingDto.extend({ schedule: TriggerScheduleDto, investigation: InvestigationInputDto.pick({ question: true }) });
type TriggerRequest = (z.infer<typeof monitoringTrigger> & { investigation?: never }) |
  (z.infer<typeof InvestigationTriggerInputDto> & { monitoring?: never });
export const TriggerInputDto: z.ZodType<TriggerRequest, TriggerRequest> = z.union([monitoringTrigger, InvestigationTriggerInputDto]);
export const TriggerDto = z.object({ id: TriggerIdDto, organisationId: TriggerIdDto, workspaceId: TriggerIdDto,
  generation: revision, ownerId: TriggerIdDto, principalId: TriggerIdDto, revision, version: revision, status: z.enum(triggerStatuses),
  reason: z.enum(triggerReasons).nullable(), createdAt: instant, updatedAt: instant, nextDue: instant.nullable(), lastOccurrence: instant.nullable(),
  scoutConfigured: z.boolean().optional(), scoutVersion: z.number().int().nonnegative().optional(), input: TriggerInputDto }).strict();
export const TriggerInspectionDto = z.union([TriggerDto, TriggerDto.pick({ id: true, revision: true, version: true, generation: true, status: true, reason: true })
  .extend({ input: z.null() })]);
export const OccurrenceDto = z.object({ id: TriggerIdDto, triggerId: TriggerIdDto, version: revision, dueAt: instant,
  status: z.enum(occurrenceStatuses), reason: z.enum(triggerReasons).nullable(), executionId: TriggerIdDto.nullable() }).strict();
export const TriggerRevisionDto = z.object({ expectedRevision: revision, generation: revision }).strict();
export const WebhookEventDto = z.object({ triggerId: TriggerIdDto, generation: revision, version: revision, eventId: TriggerIdDto }).strict();
export const TriggerCreateDto = z.object({ generation: revision, input: TriggerInputDto }).strict();
export const TriggerVersionInputDto = TriggerRevisionDto.extend({ input: TriggerInputDto });
export const TriggerLifecycleDto = TriggerRevisionDto.extend({ action: z.enum(["pause", "resume", "cancel"]) });
const option = TriggerBindingDto
  .extend({ resource: z.string().min(1).max(256), name: z.string().min(1).max(160) });
export const TriggerOptionsDto = z.object({ generation: revision, choices: z.array(option).max(triggerLimits.definitions) }).strict();

export const DesiredScheduleDto = TriggerDto.pick({ id: true, organisationId: true, workspaceId: true, generation: true,
  version: true, revision: true }).extend({ schedule: TriggerScheduleDto, firstDue: instant.nullable(),
  state: z.enum(["enabled","disabled","absent"]) }).strict();
// Retention keeps just the immutable addressing fields and the terminal deletion intent.
export const ScheduleIntentDto = z.union([DesiredScheduleDto, DesiredScheduleDto.omit({ schedule: true, firstDue: true })
  .extend({ state: z.literal("absent") })]);
export const ScheduledWakeupDto = WebhookEventDto.omit({ eventId: true }).extend({ organisationId: TriggerIdDto,
  workspaceId: TriggerIdDto, scheduleRevision: revision, dueAt: instant }).strict();
