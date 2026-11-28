import type { ModelCallIdentity, ModelExposure, ProviderModelAttempt, ProviderModelRequest } from "@agentcontext/domain";
import type { ModelProviderAdapter, ModelScheduler } from "@agentcontext/ports";

export interface ScriptedModelAssignment {
  readonly identity: ModelCallIdentity;
  readonly exposure: ModelExposure;
  readonly steps: readonly { readonly result: ProviderModelAttempt; readonly delayMs?: number }[];
}

const key = ({ organisationId, workspaceId, executionId, modelCallId }: ModelCallIdentity) =>
  JSON.stringify([organisationId, workspaceId, executionId, modelCallId]);

export class ScriptedModelAdapter implements ModelProviderAdapter {
  private readonly scripts = new Map<string, ScriptedModelAssignment>();

  constructor(assignments: readonly ScriptedModelAssignment[], private readonly scheduler: ModelScheduler,
    private readonly decide?: (request: ProviderModelRequest) => ProviderModelAttempt["outcome"]) {
    for (const assignment of assignments) {
      const identity = key(assignment.identity);
      if (this.scripts.has(identity)) throw new Error("Duplicate scripted model call identity");
      this.scripts.set(identity, structuredClone(assignment));
    }
  }

  estimate(request: ProviderModelRequest): ModelExposure | null {
    const script = this.scripts.get(key(request.identity));
    return script ? { ...script.exposure } : null;
  }

  async invoke(request: ProviderModelRequest, { attempt, signal }: { attempt: number; signal: AbortSignal }): Promise<ProviderModelAttempt> {
    if (signal.aborted) throw new Error("Scripted model call cancelled");
    const step = this.scripts.get(key(request.identity))?.steps[attempt - 1];
    if (!step) return { outcome: { kind: "failure", code: "permanent_provider_failure" } };

    const delayMs = step.delayMs;
    if (delayMs !== undefined && delayMs > 0) {
      let stopTimer = () => {};
      let abort = () => {};
      try {
        await new Promise<void>((resolve, reject) => {
          abort = () => reject(new Error("Scripted model call cancelled"));
          stopTimer = this.scheduler.schedule(delayMs, resolve);
          signal.addEventListener("abort", abort, { once: true });
        });
      } finally {
        stopTimer();
        signal.removeEventListener("abort", abort);
      }
    }
    if (signal.aborted) throw new Error("Scripted model call cancelled");
    const result = structuredClone(step.result);
    if (this.decide) return { ...result, outcome: this.decide(request) };
    return result.usage ? { ...result, usage: { ...result.usage, provenance: "scripted" } } : result;
  }
}
