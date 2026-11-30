import { recordTrace } from "@agentcontext/ports/execution";
import { safeContent } from "@agentcontext/domain";
import { executionTraceId, traceLimits, type TraceDetail, type TraceEvent, type TraceScope, type TraceWindow,
  type TraceEvidence } from "@agentcontext/domain/execution";
import type { Clock } from "@agentcontext/ports";
import type { ExecutionTraceRepository } from "@agentcontext/ports/execution";
import { observedClock } from "./observed-clock";

interface History {
  scope: TraceScope;
  head: number;
  events: TraceEvent[];
  lost: boolean;
  authorities: Map<string, TraceWindow["authorities"][number]>;
  authoritiesComplete: boolean;
}
const emptyCounts = () => ({ modelCalls: 0, modelEntries: 0, invocations: 0, providerEntries: 0 });

export class InMemoryExecutionTraces implements ExecutionTraceRepository {
  private readonly traces = new Map<string, History>();
  private readonly clock: Clock;
  constructor(clock: Clock, private readonly generation: () => number,
    private readonly validate: (detail: TraceDetail) => boolean,
    private readonly beforeAppend?: (detail: TraceDetail) => void) { this.clock = observedClock(clock); }

  private history(scope: TraceScope) {
    if (scope.simulationGeneration !== this.generation()) return;
    const key = executionTraceId(scope);
    let history = this.traces.get(key);
    if (!history) {
      if (this.traces.size >= traceLimits.executions) return;
      history = { scope: { id: scope.id, organisationId: scope.organisationId, workspaceId: scope.workspaceId, simulationGeneration: scope.simulationGeneration }, head: 0, events: [], lost: false, authorities: new Map(), authoritiesComplete: true };
      this.traces.set(key, history);
    }
    return history;
  }

  markLost(scope: TraceScope, missingAuthority: boolean) {
    const history = this.history(scope);
    if (history) {
      history.lost = true;
      if (missingAuthority) history.authoritiesComplete = false;
    }
  }

  record(scope: TraceScope, evidence: TraceEvidence, detail: TraceDetail, occurredAt?: string) {
    const history = this.history(scope);
    if (!history) return;
    let authorityCaptured = detail.kind !== "connector";
    try {
      if (detail.kind === "audit-unavailable") history.lost = true;
      const sequence = history.head + 1;
      if (!Number.isSafeInteger(sequence) || !this.validate(detail) || !safeContent(detail, traceLimits.bytes)) {
        history.lost = true;
        if (detail.kind === "connector") history.authoritiesComplete = false;
        return;
      }
      // A lost event prefix must never discard the access dependencies of the remaining history.
      if (detail.kind === "connector") {
        const { invocationId, connectorId, credentialVersion, delegationIds } = detail;
        const authority = { invocationId, connectorId, credentialVersion, delegationIds: [...delegationIds].sort(),
          ...(detail.consentIds && { consentIds: [...detail.consentIds].sort() }) };
        const key = JSON.stringify(authority);
        if (!history.authorities.has(key)) {
          if (history.authorities.size < traceLimits.events) history.authorities.set(key, authority);
          else history.authoritiesComplete = false;
        }
        authorityCaptured = true;
      }
      this.beforeAppend?.(detail);
      const observedAt = this.clock.now().toISOString();
      if (occurredAt !== undefined && !Number.isFinite(Date.parse(occurredAt))) { history.lost = true; return; }
      // Source revisions and receipts identify immutable facts. Repeated diagnostics are independent observations.
      if (detail.kind === "scout-observation" || detail.kind === "invocation" || detail.kind === "approval" || detail.kind === "audit" ||
          detail.kind === "checkpoint" || detail.kind === "execution" || detail.kind === "model-settlement" || detail.kind === "model-reservation") {
        const encoded = JSON.stringify(detail);
        if (history.events.some(e => e.detail.kind === detail.kind && JSON.stringify(e.detail) === encoded)) return;
      }
      history.events.push({ sequence, evidence, detail: structuredClone(detail), occurredAt: occurredAt ?? observedAt, observedAt });
      history.head = sequence;
      if (history.events.length > traceLimits.events) history.events.shift();
    } catch {
      history.lost = true;
      if (!authorityCaptured) history.authoritiesComplete = false;
    }
  }

  relatedConnectorMutation(event: import("@agentcontext/domain").AuditEvent) {
    const { action, resourceId: connectorId, metadata } = event;
    if (!connectorId || !(action === "connector:delegation:revoke" || action === "connector:consent:revoke")) return;
    const grantId = typeof metadata.correlationId === "string" ? metadata.correlationId : null, revision = metadata.connectorAccessRevision;
    if (typeof revision !== "number" || grantId === null) return;
    for (const { scope, authorities } of this.traces.values()) {
      if (scope.organisationId !== event.organisationId || scope.workspaceId !== event.workspaceId) continue;
      // Credential-only audit events lack a version. Only an exact original grant can establish this link.
      if ([...authorities.values()].some(d => d.connectorId === connectorId && (d.delegationIds.includes(grantId) || d.consentIds?.includes(grantId)))) {
        recordTrace(this, scope, "committed", { kind: "connector-mutation", action, connectorId, revision, grantId, auditId: event.id }, event.timestamp);
      }
    }
  }

  page(scope: TraceScope, after: number): TraceWindow | null {
    const key = executionTraceId(scope), history = this.traces.get(key);
    if (scope.simulationGeneration !== this.generation() || !Number.isSafeInteger(after) || after < 0 || after > (history?.head ?? 0)) return null;
    const retainedCounts = emptyCounts();
    if (!history) return { authoritiesComplete: true, authorities: [], available: false, lost: true, floor: 0, head: 0, events: [], next: null, retainedCounts, waitingMs: null };
    const { events, head, lost } = history, floor = (events[0]?.sequence ?? 1) - 1;
    const page = events.filter(e => e.sequence > after).slice(0, traceLimits.page);
    let waitingAt: number | null = null, elapsed = 0;
    for (const { detail, occurredAt } of events) {
      if (detail.kind === "model-reservation") retainedCounts.modelCalls++;
      if (detail.kind === "model-entry") retainedCounts.modelEntries++;
      if (detail.kind === "invocation") retainedCounts.invocations++;
      if (detail.kind === "gateway" && detail.stage === "adapter-entered" ||
          detail.kind === "write" && detail.operation === "write-entered") retainedCounts.providerEntries++;
      if (detail.kind === "execution") {
        const time = Date.parse(occurredAt);
        if (detail.state === "waiting-human") waitingAt = time;
        else if (waitingAt !== null && detail.state !== "cancellation-requested") {
          elapsed += Math.max(0, time - waitingAt);
          waitingAt = null;
        }
      }
    }
    const last = page.at(-1)?.sequence;
    return { authoritiesComplete: history.authoritiesComplete, authorities: structuredClone([...history.authorities.values()]), available: true, lost, floor, head, events: structuredClone(page), retainedCounts,
      waitingMs: lost || floor || waitingAt !== null || !Number.isSafeInteger(elapsed) ? null : elapsed,
      next: last !== undefined && last < head ? key + "/" + last : null };
  }
}
