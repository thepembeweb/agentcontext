import { safeTraceObserver } from "@agentcontext/ports/execution";
import {
  canonicalJson, isJiraCreate, jiraCreate, jiraProjectId, sha256,
  type JiraEffect, type JiraIssueInput, type WriteObservation, type WriteOperationBinding
} from "@agentcontext/domain";
import { toolOperationKey } from "@agentcontext/domain/execution";
import type { Clock } from "@agentcontext/ports";
import type { ProviderWriteAdapter } from "@agentcontext/ports/execution";
import type { SyntheticConnectorScope } from "./tool-connectors";

export const jiraConnectorId = "connector-northstar-jira-writes";
type RecordValue = { binding: WriteOperationBinding; effect: JiraEffect | null };
export interface JiraFaults {
  beforeMutation?(): void;
  afterMutation?(effect: JiraEffect): Promise<unknown>;
  lookupUnavailable?(): boolean;
}
function same(a: unknown, b: unknown) {
  try { return canonicalJson(JSON.parse(JSON.stringify(a))) === canonicalJson(JSON.parse(JSON.stringify(b))); }
  catch { return false; }
}

/** Atomic, process-local Jira simulation. Only confirmed refusals create negative evidence. */
export class SyntheticJira implements ProviderWriteAdapter {
  readonly id = jiraCreate.adapterId;
  readonly capability = jiraCreate.capability;
  readonly guarantee = jiraCreate.effect;
  readonly kind = "write";
  private readonly operations = new Map<string, RecordValue>();
  private readonly issues = new Map<string, { input: JiraIssueInput; effect: JiraEffect }>();
  private readonly executionEntries = new Map<string, number>();
  /** Provider-local counts for one workspace and generation. Overflow withholds the count. */
  evaluationCounts(scope: import("@agentcontext/domain/execution").TraceScope) {
    if (!this.generationCurrent() || scope.workspaceId !== this.scope.workspaceId || scope.organisationId !== this.scope.organisationId ||
        scope.simulationGeneration !== this.scope.generation) return null;
    let effects = 0;
    for (const { effect } of this.issues.values()) if (effect.binding.executionId === scope.id) effects++;
    return { entries: this.executionEntries.get(scope.id) ?? (this.executionEntries.size < 4096 ? 0 : null), effects };
  }
  private version = 0;
  private shared = true;
  private enabled = true;
  readonly counters = { entries: 0, creations: 0, replays: 0, lookups: 0 };
  constructor(private readonly scope: { organisationId: string; workspaceId: string; generation: number },
    private readonly clock: Clock, private readonly parse: (raw: unknown) => JiraIssueInput, private readonly faults: JiraFaults = {},
    private readonly event?: (binding: WriteOperationBinding, type: "write-entered" | "write-confirmed", effectId?: string) => void,
    private readonly generationCurrent = () => true, private readonly traceLost?: (binding: WriteOperationBinding) => void) { }
  revision() { return this.version; }
  setAccess(active: boolean, shared: boolean) {
    if (active !== this.enabled || shared !== this.shared) { this.version++; this.enabled = active; this.shared = shared; }
  }
  connector(): SyntheticConnectorScope {
    const resource = { connectorId: jiraConnectorId, providerResourceId: jiraProjectId("CHECKOUT"), capabilities: [this.capability] };
    return {
      connector: {
        id: jiraConnectorId, provider: "jira", ownership: { type: "organisation", organisationId: this.scope.organisationId },
        status: this.enabled ? "active" : "disabled"
      }, connection: "synthetic", inventory: [resource], shares:
        this.shared ? [{ ...this.scope, connectorId: jiraConnectorId, status: "active", resources: [resource] }] : []
    };
  }
  createdIssues() { return structuredClone([...this.issues.values()]); }

  private scoped(b: WriteOperationBinding) {
    return this.generationCurrent() && b.provider === "synthetic-jira" && b.connectorId === jiraConnectorId && b.generation === this.scope.generation &&
      b.organisationId === this.scope.organisationId && b.workspaceId === this.scope.workspaceId && b.projectId === jiraProjectId("CHECKOUT") &&
      isJiraCreate(b.tool) && /^[a-f0-9]{64}$/u.test(b.operationKey) && /^[a-f0-9]{64}$/u.test(b.invocationId) &&
      b.attemptId === b.invocationId + ":a1" && !!b.approvalId;
  }

  async prepareWrite(binding: WriteOperationBinding, args: import("@agentcontext/domain").ModelJsonObject, signal: AbortSignal) {
    const b = structuredClone(binding), input = this.parse(args);
    if (!this.scoped(b) || input.projectKey !== "CHECKOUT" || await sha256(canonicalJson({ ...input })) !== b.argumentHash ||
      await toolOperationKey(b.invocationId, b.tool, b.connectorId, { id: b.projectId }, b.argumentHash) !== b.operationKey) throw new Error("Invalid synthetic Jira binding");
    const proposed = { projectKey: input.projectKey, summary: input.summary, description: input.description };
    return async (_timeout: number, active: AbortSignal) => {
      if (!this.scoped(b) || signal.aborted || active.aborted || !this.enabled || !this.shared) throw new Error("Synthetic Jira unavailable");
      this.counters.entries++;
      if (this.executionEntries.has(b.executionId) || this.executionEntries.size < 4096) {
        this.executionEntries.set(b.executionId, (this.executionEntries.get(b.executionId) ?? 0) + 1);
      }
      safeTraceObserver(this.event, this.traceLost)(b, "write-entered");
      const previous = this.operations.get(b.operationKey);
      if (previous) {
        if (!same(previous.binding, b) || !previous.effect) throw new Error("Conflicting or closed Jira operation");
        this.counters.replays++;
        return structuredClone(previous.effect);
      }
      if (this.operations.size >= 4096) throw new Error("Synthetic Jira capacity exhausted");
      try { this.faults.beforeMutation?.(); }
      catch (error) {
        this.operations.set(b.operationKey, { binding: b, effect: null });
        throw error;
      }
      const number = this.issues.size + 1;
      if (!Number.isSafeInteger(number)) throw new Error("Synthetic issue capacity exhausted");
      const issueKey = proposed.projectKey + "-" + number;
      const effect: JiraEffect = {
        binding: b, issue: {
          provider: "synthetic-jira", projectId: b.projectId, projectKey: proposed.projectKey,
          issueType: "Task", issueId: "synthetic-jira-issue-" + number, issueKey, createdAt: this.clock.now().toISOString()
        }
      };
      this.issues.set(issueKey, { input: proposed, effect });
      this.operations.set(b.operationKey, { binding: b, effect });
      this.counters.creations++;
      safeTraceObserver(this.event, this.traceLost)(b, "write-confirmed", effect.issue.issueId);
      return this.faults.afterMutation ? this.faults.afterMutation(structuredClone(effect)) : structuredClone(effect);
    };
  }

  confirms(b: WriteOperationBinding, raw: unknown): raw is JiraEffect {
    const row = this.operations.get(b.operationKey);
    return this.scoped(b) && !!row?.effect && same(b, row.binding) && same(row.effect, raw);
  }
  confirmsAbsence(b: WriteOperationBinding) {
    const row = this.operations.get(b.operationKey);
    return this.scoped(b) && row?.effect === null && same(b, row.binding);
  }
  reconcile(b: WriteOperationBinding): WriteObservation {
    this.counters.lookups++;
    const row = this.operations.get(b.operationKey);
    if (!this.scoped(b) || this.faults.lookupUnavailable?.() || !row || !same(b, row.binding)) return { status: "unknown" };
    return row.effect ? { status: "confirmed", effect: structuredClone(row.effect) } : { status: "absent", binding: structuredClone(row.binding) };
  }
}
