import { LogicalDeliveryIdDto, QueueNotificationDto } from "@agentcontext/contracts/execution";
import { z } from "zod";

const n = z.number().int().safe().nonnegative();
const key = z.string().min(1).max(200);
export const outboxSchema = QueueNotificationDto.unwrap().extend({
  organisationId: key, workspaceId: key, logicalId: LogicalDeliveryIdDto,
  kind: z.enum(["admission","resume","recovery"]), revision: n.positive(),
  status: z.enum(["pending","claimed","published","failed","obsolete"]),
  createdMs: n, dueMs: n, attempts: n, budgetStart: n, epoch: n, owner: key.nullable(), attemptedMs: n.nullable(),
  error: z.enum(["unknown_send","configuration","budget"]).nullable(),
  settledOwner: key.optional(),providerId: key.nullable(), publishedMs: n.nullable(), repairOperation: key.nullable()
}).strict().refine(r => (r.status === "claimed") === (r.owner !== null) &&
  (r.status !== "published" || r.providerId !== null && r.publishedMs !== null) && r.budgetStart <= r.attempts);

function index(name: string, keys: string[], unique = false) {
  return { collection: "exec_outbox" as const, name, keys, unique };
}
export const outboxIndexes = [
  index("delivery_identity",["logicalId"],true),
  index("execution_delivery_revision",["organisationId","workspaceId","executionId","simulationGeneration","revision"],true),
  index("publication_due",["status","dueMs","logicalId"])
];
