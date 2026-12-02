import type { AuditEvent, ResourceGroup } from "@agentcontext/domain";
import type { Reviewed } from "../src/schema";

export const tenant = { organisationId: "org-fixture",workspaceId: "ws-fixture" };
export const actor = { ...tenant,principalId: "user-fixture",sessionId: "session-fixture" };
export const timestamp = "2026-01-01T00:00:00.000Z";
export const clock = { now: () => new Date(timestamp) };
export const original = { connectorId: "org-connector", provider: "github",kind: "repository",providerResourceId: "sample",region: null } as const;
export const destination = { ...original,connectorId: "local-connector" };
export const group: ResourceGroup = { ...tenant,id: "group",name: "Example",description: "",createdAt: timestamp,updatedAt: timestamp,
  createdBy: actor.principalId,members: [original,destination], revision: 1,status: "active" };
export const workspace = { ...tenant,schemaVersion: 1,status: "active",mode: "managed",revision: 1,dependencyRevision: 1,authorityRevision: 1,generation: 1,fence: 1 };
const stamp = (id: string) => ({ id,revision: 1 });
export const review: Reviewed = { ...actor,workspaceRevision: 1,dependencyRevision: 1,authorityRevision: 1,
  connectors: [stamp(original.connectorId),stamp(destination.connectorId)],shares: [stamp("share")],sources: [stamp("source")],
  groups: [stamp("group")],profiles: [],profileVersions: [], plan: { id: "attempt",workspaceId: tenant.workspaceId,generation: 1,revision: 1,
    from: "managed",to: "independent",status: "ready",blockers: [],mappings: [{ source: original,destination,capabilities: ["read"] }],
    profiles: [],sources: ["Source"],groups: [{ id: "group",name: "Example",eligibleMembers: 1,mappedDestinations: [destination],mergedMembers: 1 }],
    expiresAt: clock.now().getTime()+600000,auditId: null,groupAction: "map",pausedJobs: false } };
export function event(id: string, next: ResourceGroup = group): AuditEvent {
  const action = next.revision === 1 ? "create" : next.status === "archived" ? "archive" : "edit";
  return { ...tenant,id,actorId: actor.principalId,requestId: "request",action: "resource-group:"+action,
    resourceType: "workspace",resourceId: next.workspaceId,outcome: "success",timestamp,
    metadata: { correlationId: next.id,connectorAccessRevision: next.revision } };
}
