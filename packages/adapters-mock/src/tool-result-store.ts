import type { ExecutionRecord, ToolAttemptReceipt } from "@agentcontext/domain/execution";
import type { ProtectedToolResult, ToolResultStore } from "@agentcontext/ports/execution";

const scope = (e: ExecutionRecord) => JSON.stringify([e.organisationId, e.workspaceId, e.principalId, e.id, e.simulationGeneration]);

interface Dependency {
  invocationId: string;
  current(time: number): boolean;
  refresh?: (() => Promise<(time: number) => boolean>) | undefined;
}

export class InMemoryToolResults implements ToolResultStore {
  private readonly issued = new Set<string>();
  private readonly content = new Map<string, ProtectedToolResult>();
  private readonly dependencies = new Map<string, Map<string, Dependency>>();
  claim(execution: ExecutionRecord, receipt: ToolAttemptReceipt) {
    const key = JSON.stringify([scope(execution), receipt.invocationId, receipt.attemptId]);
    if (this.issued.has(key)) return false;
    this.issued.add(key);
    return true;
  }
  put(e: ExecutionRecord, id: string, ref: string, result: ProtectedToolResult) {
    const key = JSON.stringify([scope(e), id, ref]);
    if (this.content.has(key)) throw new Error("Duplicate protected result");
    this.content.set(key, structuredClone(result));
  }
  get(e: ExecutionRecord, id: string, ref: string) {
    return structuredClone(this.content.get(JSON.stringify([scope(e), id, ref])) ?? null);
  }
  consumed(e: ExecutionRecord) {
    const entries = [];
    for (const [ref, dependency] of this.dependencies.get(scope(e)) ?? []) {
      const result = this.get(e, dependency.invocationId, ref);
      if (result) entries.push({ invocationId: dependency.invocationId, ref, result });
    }
    return entries;
  }
  depend(e: ExecutionRecord, invocationId: string, ref: string, current: (time: number) => boolean, refresh?: Dependency["refresh"]) {
    const key = scope(e);
    const proofs = this.dependencies.get(key) ?? new Map();
    proofs.set(ref, { invocationId, current, refresh });
    this.dependencies.set(key, proofs);
  }
  async refresh(e: ExecutionRecord, time: number) {
    const dependencies = this.dependencies.get(scope(e));
    if (!dependencies) return;
    for (const [ref, prior] of dependencies) {
      if (prior.current(time) || !prior.refresh) continue;
      const current = await prior.refresh();
      if (dependencies.get(ref) === prior) dependencies.set(ref, { ...prior,current });
    }
  }
  current(e: ExecutionRecord, time: number) {
    for (const proof of this.dependencies.get(scope(e))?.values() ?? []) if (!proof.current(time)) return false;
    return true;
  }
}
