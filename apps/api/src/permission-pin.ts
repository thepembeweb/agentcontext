import { z } from "zod";
import { attributionSchema, PersistenceError, revisionSchema } from "@agentcontext/adapters-mongodb";
import { permissionScopeMatches } from "@agentcontext/application";
import { EvaluatePermissionInput, PermissionsResponse, WorkspaceMembershipDto } from "@agentcontext/contracts";
import type { Permission } from "@agentcontext/domain";

const actor = attributionSchema.readonly();
const action = PermissionsResponse.shape.data.shape.owner.element;
const reference = z.object({
  type: EvaluatePermissionInput.shape.resourceType,
  id: EvaluatePermissionInput.shape.resourceId,
  workspaceId: WorkspaceMembershipDto.shape.workspaceId
}).strict();
const scope = z.object({
  resource: reference.readonly(),
  parentResource: reference.extend({ type: reference.shape.type.extract(["knowledge-collection"]) }).readonly().optional(),
  sourceResource: reference.extend({ type: reference.shape.type.extract(["quick-note", "knowledge-source"]) }).readonly().optional()
}).strict().transform(({ resource, parentResource, sourceResource }) => ({
  resource, ...(parentResource && { parentResource }), ...(sourceResource && { sourceResource })
})).readonly();

const pin = z.object({
  actor, action, scope, revision: revisionSchema, role: WorkspaceMembershipDto.shape.role.nullable(),
  validUntil: z.number().int().safe().refine(ms => Number.isFinite(new Date(ms).getTime()))
}).strict().readonly();

export type PermissionPin = z.output<typeof pin>;

// Zod constructs fresh objects at each level before applying readonly's shallow runtime freeze.
function capture<S extends z.ZodTypeAny>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new PersistenceError("invalid_input");
  return parsed.data;
}

export const captureActor = (input: unknown) => capture(actor, input);
export const captureAction = (input: unknown) => capture(action, input);

export function captureScope(input: unknown, workspaceId: string, permission: Permission) {
  const result = capture(scope, input);
  if (!permissionScopeMatches(workspaceId, permission, result)) throw new PersistenceError("not_found");
  return result;
}

// Trusted server history metadata. Parsing cannot establish provenance or authorise a disclosure.
export function captureHistoryPin(input: unknown, organisationId: string): PermissionPin {
  const result = capture(pin, input);
  if (result.actor.organisationId !== organisationId || !permissionScopeMatches(result.actor.workspaceId, result.action, result.scope)) {
    throw new PersistenceError("invalid_input");
  }
  return result;
}
