import { lambdaPeriods, maxLambdaDatapoints, maxLambdaWindowMinutes } from "./lambda-tools";
import type { ScoutTarget, ScoutWindow } from "./scout";

export const lambdaScoutProfile = "agent-lambda-scout";
export const lambdaScoutGraph = { id: "graph-scout", version: 2 } as const;
export const lambdaScoutTool = { id: "lambda-metrics", version: 2 } as const;
export const lambdaScoutSignals = ["Duration", "Errors", "Throttles", "Invocations", "ErrorRate"] as const;
export type LambdaScoutSignal = typeof lambdaScoutSignals[number];
export const lambdaSignal = (signal: LambdaScoutSignal) => ({
  metric: signal === "ErrorRate" ? "Errors" as const : signal,
  statistic: signal === "Duration" ? "p95" as const : "Sum" as const,
  unit: signal === "ErrorRate" ? "Ratio" : signal === "Duration" ? "Milliseconds" : "Count"
});
export interface LambdaMonitoring {
  signal: LambdaScoutSignal;
  lookbackMinutes: number;
  periodSeconds: typeof lambdaPeriods[number];
}
export interface LambdaMonitoringInput extends LambdaMonitoring {
  scoutId: string; scoutVersion: number; target: ScoutTarget; window: ScoutWindow;
  triggerId: string; triggerVersion: number; occurrenceId: string;
}
export function validLambdaMonitoring(m: LambdaMonitoring) {
  const points = m.lookbackMinutes * 60 / m.periodSeconds;
  return lambdaScoutSignals.includes(m.signal) && lambdaPeriods.includes(m.periodSeconds) &&
    Number.isInteger(m.lookbackMinutes) && m.lookbackMinutes > 0 && m.lookbackMinutes <= maxLambdaWindowMinutes &&
    Number.isInteger(points) && points <= maxLambdaDatapoints;
}

export function compatibleMonitoringPolicy(p: import("./scout").ScoutPolicy, m: LambdaMonitoring) {
  return p.metric === m.signal && p.unit === lambdaSignal(m.signal).unit &&
    p.lookbackMinutes === m.lookbackMinutes && p.minSamples <= m.lookbackMinutes * 60 / m.periodSeconds;
}

export function isScoutInvestigation(e: Pick<import("./execution").ExecutionRecord, "id" | "trigger">) {
  return !!e.trigger && /^insights-[a-f0-9]{64}$/u.test(e.id);
}
