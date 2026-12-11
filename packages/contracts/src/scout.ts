import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { scoutComparators, scoutLimits, scoutReasons, scoutRuleKinds, triggerStatuses } from "@agentcontext/domain";
import { TriggerBindingDto, TriggerIdDto } from "./trigger";
import { ExecutionStatusDto } from "./execution";
import { VersionedReferenceDto } from "./agent-composition";

const policy = z.object({
  metric: TriggerIdDto, unit: TriggerIdDto,
  lookbackMinutes: z.number().int().min(1).max(scoutLimits.lookbackMinutes),
  minSamples: z.number().int().min(1).max(scoutLimits.samples),
  baseline: z.number().finite().nullable(),
  rule: z.object({ id: TriggerIdDto, kind: z.enum(scoutRuleKinds), comparator: z.enum(scoutComparators),
    threshold: z.number().finite() }).strict()
}).strict();
export const ScoutPolicyDto = policy.refine(p => p.rule.kind === "threshold" || p.rule.threshold >= 0, "Deviation thresholds must be nonnegative");
const positive = z.number().int().positive().safe(), zero = z.number().int().nonnegative().safe();
const id = TriggerIdDto, utc = TimestampDto, hash = z.string().regex(/^[a-f0-9]{64}$/u);
const target = z.object({ connectorId: id, resourceId: z.string().min(1).max(256), region: id }).strict();
const window = z.object({ start: utc, end: utc }).strict();
const refs = z.array(z.string().min(1).max(160)).max(scoutLimits.references);
const scope = { organisationId: id, workspaceId: id, generation: positive, principalId: id };
const definition = z.object({ ...scope, id, ownerId: id, triggerId: id, version: positive, revision: positive, createdAt: utc, updatedAt: utc }).strict();
const version = policy.extend({ version: positive, archetype: VersionedReferenceDto, triggerVersion: positive,
  agentProfileId: id, agentProfileVersionId: id, target, scheduleAnchor: utc.optional(), activatedAt: utc.optional(), occurrenceOffset: zero });
const observation = z.object({ id: hash, scoutId: id, version: positive, occurrenceId: id, executionId: id,
  target, window, dueAt: utc, completedAt: utc, acceptedAt: utc, observedAt: utc.nullable(),
  metric: id, unit: id, value: z.number().finite().nullable(), samples: zero.max(scoutLimits.samples), complete: z.boolean(), refs }).strict();
const assessment = z.object({ observationId: hash, ruleId: id, verdict: z.enum(["normal", "anomalous", "indeterminate"]), reason: z.enum(scoutReasons) }).strict();
const episode = z.object({ id, scoutId: id, version: positive, target, ruleId: id, state: z.enum(["open", "recovered"]),
  openingObservationId: hash, firstDetectedAt: utc, lastAnomalousObservationId: hash, anomalousCount: positive,
  recoveryObservationId: hash.nullable(), closedAt: utc.nullable(), openingIntentId: id }).strict();
const intent = z.object({ id, scoutId: id, episodeId: id, observationId: hash, refs, recipientId: id, generation: positive,
  transition: z.literal("opened"), status: z.literal("pending"), createdAt: utc }).strict();
const investigation = z.object({ ...scope, scoutId: id, version: positive, episodeId: id, observationId: hash, executionId: id, target, window, refs }).strict();
export const ScoutConfigureDto = z.object({ generation: positive, triggerVersion: positive, expectedVersion: zero,
  destination: TriggerBindingDto.optional(),
  policy: ScoutPolicyDto }).strict();
export const ScoutConfiguredDto = z.object({ id, version: positive }).strict();
export const LambdaReportDto = z.object({ id: z.string().max(256), cadence: z.enum(["daily", "weekly"]), interval: window,
  scheduled: z.boolean(), target, metric: id, unit: id, eligible: zero, completeObservations: zero, incompleteObservations: zero, indeterminate: zero,
  coveredMinutes: z.number().finite().nonnegative(), periodMinutes: positive, minimum: z.number().finite().nullable(),
  maximum: z.number().finite().nullable(), total: z.number().finite().nullable(), opened: zero, recovered: zero, ongoing: zero,
  expected: zero, actualOccurrences: zero, retainedObservations: zero, scheduleHistoryComplete: z.boolean(),
  missing: zero, skipped: zero, complete: z.boolean(), investigations: z.array(id).max(scoutLimits.observations) }).strict();
export const ScoutInspectionDto = z.object({ definition, versions: z.array(version).min(1).max(scoutLimits.versions),
  status: z.enum([...triggerStatuses, "configuration-changed", "history-full", "native-evidence-unavailable"]), latestAssessment: assessment.nullable(),
  latestAttempt: z.object({ observationId: hash, triggerId: id, triggerVersion: positive, version: positive, occurrenceId: id, executionId: id,
    window, completedAt: utc, status: z.enum(["succeeded", "failed", "cancelled"]) }).strict().nullable(),
  latestMeasurement: observation.nullable(),
  readings: z.array(z.object({ observation, assessment, disposition: z.enum(["current", "historical"]) }).strict()).max(scoutLimits.observations),
  episodes: z.array(episode).max(scoutLimits.observations), intents: z.array(intent).max(scoutLimits.observations),
  reports: z.array(LambdaReportDto).max(4).optional(),
  handoffs: z.array(z.object({ episodeId: id, state: z.enum(["unavailable", "blocked", "reserved", "admitted"]),
    executionId: id.nullable(), executionStatus: ExecutionStatusDto.nullable() }).strict()).max(scoutLimits.observations).optional(),
  investigationIntents: z.array(investigation).max(scoutLimits.observations) }).strict();
