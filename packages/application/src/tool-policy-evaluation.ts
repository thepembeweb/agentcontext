import { evaluateToolPolicies, maxWorkspaceToolPolicies, type ToolPermissionPolicy, type ToolPolicyContext, type ToolPolicyDecision } from "@agentcontext/domain";
import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";
import type { Clock, ToolPolicyAuthority, ToolPolicyRepository } from "@agentcontext/ports";

export function decisionValidity(decision: ToolPolicyDecision, epoch: number, now: number) {
  if (decision.epoch !== epoch) return "STALE_POLICY_REVISION";
  if (decision.validUntil !== null && now >= decision.validUntil) return "POLICY_DECISION_EXPIRED";
  return "CURRENT";
}
export class ToolPolicyEvaluation implements ToolPolicyAuthority {
  private highWater = -Infinity;
  constructor(private readonly repository: ToolPolicyRepository, private readonly clock: Clock,
    private readonly generationCurrent: () => boolean, private readonly codec: import("./execution-service").ExecutionDecoder<ToolPermissionPolicy>) {}
  now(time: number) {
    const now = Math.max(time, this.clock.now().getTime(), this.highWater);
    if (!Number.isFinite(now)) throw new ToolGatewayError("TOOL_POLICY_UNAVAILABLE");
    return this.highWater = now;
  }
  prepare(trusted: ToolPolicyContext) {
    const context = structuredClone(trusted);
    let decision: ToolPolicyDecision | undefined;
    return (time: number) => {
      try {
        if (!this.generationCurrent()) throw new ToolGatewayError("TOOL_POLICY_UNAVAILABLE");
        const now = this.now(time);
        const epoch = this.repository.epoch(context.organisationId, context.workspaceId);
        if (!Number.isSafeInteger(epoch) || epoch < 0) throw new ToolGatewayError("TOOL_POLICY_UNAVAILABLE");
        if (!decision || decisionValidity(decision, epoch, now) !== "CURRENT") {
          const snapshot = this.repository.policies(context.organisationId, context.workspaceId);
          if (snapshot.length > maxWorkspaceToolPolicies) throw new ToolGatewayError("TOOL_POLICY_UNAVAILABLE");
          const rows = snapshot.map(row => {
            const result = this.codec.safeParse(row);
            if (!result.success || result.data.organisationId !== context.organisationId || result.data.workspaceId !== context.workspaceId) {
              throw new ToolGatewayError("TOOL_POLICY_UNAVAILABLE");
            }
            return result.data;
          });
          decision = evaluateToolPolicies(context, rows, epoch, now);
        }
        return decision;
      } catch { throw new ToolGatewayError("TOOL_POLICY_UNAVAILABLE"); }
    };
  }
}
