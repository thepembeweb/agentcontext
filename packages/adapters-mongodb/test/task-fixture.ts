import { taskTriggerId, type AuditEvent, type TriggerState } from "@agentcontext/domain";
import { actor, tenant, timestamp } from "./fixtures";
import { executionFixture, executionLimits } from "./execution-conformance";
import { decode } from "../src/schema";
export const owner = { ...tenant, ownerId: actor.principalId, generation: 1 };
export function organisationFixture() {
  return decode("iam_organisations",{ id: owner.organisationId,name: "Fixture",slug: "fixture",status: "active",
    connectorPolicy: { allowIndependentConnectors: true },publicationPolicy: { requireIndependentReview: false },
    createdAt: timestamp,updatedAt: timestamp,schemaVersion: 1,revision: 1,fence: 1,singleton: "organisation" });
}
export function initial(taskId: string): TriggerState {
  const id = taskTriggerId(taskId), pin = executionFixture().compositionSnapshot;
  const input = { agentProfileId: pin.agentProfileId, agentProfileVersionId: pin.agentProfileVersionId, selectionRevision: 0,
    consentIds: ["consent"], investigation: { question: "Inspect checkout duration" }, schedule: { kind: "interval" as const, minutes: 60 as const } };
  return { definition: { ...owner, id, principalId: owner.ownerId, version: 1, revision: 1, status: "active", reason: null,
    createdAt: timestamp, updatedAt: timestamp, nextDue: "2026-01-01T01:00:00.000Z", lastOccurrence: null }, occurrences: [],
    versions: [{ version: 1, input, composition: pin, bindings: [{ connectorId: "connector", providerResourceId: "checkout",
      consentId: "consent", credentialVersion: 1, delegationId: null, region: "eu-west-1", capability: "read" }] }],
    task: { id: taskId, creationKey: "confirmed-request", activatedOnCreate: true, draft: false, unfulfilled: false,
      runs: [], cancelling: [], settled: [], versions: [{ createdAt: timestamp, configuration: { name: "Checkout",
        instructions: "Inspect checkout duration", trigger: input, condition: { kind: "unconditional" },
        stopRule: { kind: "schedule" }, notificationPolicy: { kind: "none" }, requestedBudgets: executionLimits } }] } };
}
export const event = (id: string, resourceId: string): AuditEvent => ({ id,...tenant,resourceId,resourceType: "task",
  actorId: owner.ownerId,requestId: "request",outcome: "success",action: "task:create",metadata: {},timestamp });

