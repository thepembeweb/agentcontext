import { TimestampDto } from "./timestamp";
import { UserDto, WorkspaceMembershipDto } from "./identity";
import { TriggerIdDto } from "./trigger";
import { z } from "zod";

export const DemoScenarioId = z.enum([
  "healthy", "new-organisation", "restricted-user", "suspended-account", "temporary-password",
  "cross-workspace-denial", "explicit-resource-denial", "indexing-failure", "lambda-investigation", "lambda-task-conversation",
  "knowledge-assistant", "jira-follow-up", "scout-anomaly", "connector-outage", "stale-documentation", "retrieval-regression"
]);
export const FaultId = z.enum(["aws-unavailable", "metrics-unavailable", "metrics-incomplete", "metrics-latency", "verification-failure",
  "model-unavailable", "model-timeout", "model-refusal", "model-invalid-output", "model-missing-usage",
  "indexing-failure", "retrieval-degradation", "jira-before-write", "jira-lost-ack", "jira-lookup-unavailable"]);
export type FaultName = z.infer<typeof FaultId>;
const count = z.number().int().min(1).max(32);
export const FaultRule = z.object({ id: FaultId, remaining: count.nullable() }).strict();
export const DemoMode = z.enum(["mock", "simulated"]);
const label = z.string().min(1).max(256);
export const DemoScenario = z.object({
  id: DemoScenarioId, version: z.literal(1), name: label, description: label,
  category: z.enum(["Organisation", "Governance", "Agents", "Knowledge"]),
  modes: z.array(DemoMode).min(1).max(2), initialTime: TimestampDto.nullable(),
  seed: z.enum(["standard", "empty", "investigation", "knowledge", "jira"]),
  personas: z.array(label).min(1).max(4), workspaces: z.array(label).max(5),
  defaultFaults: z.array(FaultRule).max(4), steps: z.array(label).min(1).max(5), expected: label
}).strict();
export const QaProfileId = z.enum(["blank", "minimal", "full", "security", "aws", "github", "knowledge", "approvals", "tasks", "failures"]);
export const QaFixtureIdentity = z.object({
  fixtureVersion: z.literal(1), profileId: QaProfileId
}).strict();
const QaPersona = UserDto.pick({ displayName: true, email: true, organisationRole: true }).extend({
  id: label, userId: label, purpose: label,
  accountState: z.enum(["active", "password-change-required", "suspended"]),
  switchEligibility: z.enum(["normal-login", "negative-test"]),
  memberships: z.array(WorkspaceMembershipDto.pick({ workspaceId: true, role: true })),
  aliases: z.array(label)
});
export const QaFixtureStatus = QaFixtureIdentity.extend({
  mode: DemoMode, scenarioId: DemoScenarioId, defaultOwnerId: label, authentication: z.literal("normal-password"),
  personas: z.array(QaPersona.extend({ profiles: z.array(QaProfileId) })),
  variants: z.array(z.object({ scenarioId: DemoScenarioId, purpose: label, modes: z.array(DemoMode) }).strict())
}).strict();
export type QaFixtureStatus = z.infer<typeof QaFixtureStatus>;

export const QaPreparationId = z.enum([
  "independent-github", "managed-github", "independent-aws", "retrieval-dataset", "knowledge-review", "task-draft", "repository-investigator"
]);
export type QaPreparationId = z.infer<typeof QaPreparationId>;
export const QaGenerationPreparation = z.object({
  version: z.literal(1),
  applied: z.array(QaPreparationId).max(QaPreparationId.options.length),
  skipped: z.array(z.object({
    preparationId: QaPreparationId,
    reason: z.enum(["alternate-scenario", "empty-scenario", "unsupported-runtime"])
  }).strict()).max(QaPreparationId.options.length)
}).strict().refine(({ applied, skipped }) =>
  new Set([...applied, ...skipped.map(step => step.preparationId)]).size === applied.length + skipped.length,
"QA preparation steps must be unique");
export type QaGenerationPreparation = z.infer<typeof QaGenerationPreparation>;
export const QaActiveFixtureStatus = QaFixtureStatus.extend({ preparation: QaGenerationPreparation }).strict();

const Generation = z.number().int().positive().safe();
const Revision = z.number().int().nonnegative().safe();
export const QaRuntimeHealth = QaFixtureIdentity.extend({ generation: Generation }).strict();
export const QaFixtureContextResponse = /* @__PURE__ */ (() => z.object({ data: QaActiveFixtureStatus
  .pick({ fixtureVersion: true, profileId: true, mode: true, scenarioId: true, defaultOwnerId: true, preparation: true })
  .extend({ generation: Generation, revision: Revision, actorId: UserDto.shape.id, personas: z.array(QaPersona.strict()) }).strict()
}).strict())();
export type QaFixtureContext = z.infer<typeof QaFixtureContextResponse>["data"];

export const ControlPin = z.object({
  expectedGeneration: Generation, expectedRevision: Revision
}).strict();
export type ControlVersion = z.infer<typeof ControlPin>;
export const maximumAdvanceMs = 86400000;
export const LabCommand = z.discriminatedUnion("operation", [
  ControlPin.extend({ operation: z.literal("advance"), milliseconds: z.number().int().min(1).max(maximumAdvanceMs) }),
  ControlPin.extend({ operation:z.literal("advance-next"), workspaceId:TriggerIdDto, triggerId:TriggerIdDto, expectedTriggerRevision:z.number().int().positive().safe() }),
  ControlPin.extend({ operation: z.literal("activate"), rule: FaultRule }),
  ControlPin.extend({ operation: z.literal("clear"), id: FaultId }),
  ControlPin.extend({ operation: z.literal("clear-all") }), ControlPin.extend({ operation: z.literal("defaults") })
]);
export type LabChange = z.infer<typeof LabCommand>;
export const DemoScenariosResponse = z.object({ data: z.object({
  current: DemoScenarioId, qa: QaActiveFixtureStatus.optional(), scenarios: z.array(DemoScenario).max(32), mode: DemoMode, canManage: z.literal(true),
  generation: z.number().int().positive().safe(), revision: Revision,
  now: TimestampDto, supportedFaults: z.array(FaultId).max(32), activeFaults: z.array(FaultRule).max(32),
  activity: z.array(z.object({ operation: label, timestamp: TimestampDto, revision: z.number().int().nonnegative() }).strict()).max(24)
}).strict() }).strict();
export type LabSnapshot = z.infer<typeof DemoScenariosResponse>["data"];
