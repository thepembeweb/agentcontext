import type { AuditEvent } from "@agentcontext/domain";
import type { AuditEventRepository } from "@agentcontext/ports";
import { IdentityState } from "./identity-state";

function copy(event: AuditEvent): AuditEvent {
  return { ...event, metadata: { ...event.metadata } };
}

export class InMemoryAuditEventRepository implements AuditEventRepository {
  constructor(private readonly state = new IdentityState()) {}

  async append(event: AuditEvent): Promise<void> {
    return this.state.write(() => {
    if (this.state.auditEvents.has(event.id)) throw new Error("Duplicate audit event ID");
    this.state.auditEvents.set(event.id, copy(event));
    });
  }

  async listByOrganisation(organisationId: string): Promise<readonly AuditEvent[]> {
    return [...this.state.auditEvents.values()].filter((event) => event.organisationId === organisationId).map(copy);
  }
}
