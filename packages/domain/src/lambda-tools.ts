import { awsSetupRegions } from "./aws-connector";

export const lambdaResourcePattern = new RegExp(
  `^arn:aws:lambda:(${awsSetupRegions.join("|")}):([0-9]{12}):function:([a-zA-Z0-9_-]{1,64})$`, "u"
);
export interface LambdaResource {
  readonly resourceId: string;
  readonly region: typeof awsSetupRegions[number];
  readonly name: string;
  readonly accountId: string;
}

export function lambdaResource(resourceId: string, region: string | undefined): LambdaResource | null {
  const match = lambdaResourcePattern.exec(resourceId);
  if (!match || region !== match[1]) return null;
  return { resourceId, region: match[1] as LambdaResource["region"], accountId: match[2]!, name: match[3]! };
}

export const lambdaDataset = "synthetic-lambda-v1";
export const lambdaSdkDataset = "aws-sdk-lambda-v1";
export const lambdaMinuteMs = 60_000;
export const maxLambdaWindowMinutes = 120;
export const maxLambdaDatapoints = 24;
export const maxLambdaLogEvents = 12;
export const lambdaPeriods = [60, 300, 900] as const;
export const lambdaMetrics = ["Invocations", "Errors", "Throttles", "Duration", "ConcurrentExecutions"] as const;
export const lambdaStatistics = ["Sum", "Average", "p50", "p95", "p99", "Maximum"] as const;
export const lambdaEventKinds = ["report", "initialization", "application-error", "application-timeout", "throttle"] as const;
export type LambdaMetric = typeof lambdaMetrics[number];
export type LambdaStatistic = typeof lambdaStatistics[number];
export type LambdaEventKind = typeof lambdaEventKinds[number];
export type LambdaWindowInput = { readonly start: string; readonly end: string } | { readonly minutes: number };
export interface LambdaWindow { readonly start: string; readonly end: string }
export interface LambdaMetricQuery {
  readonly window: LambdaWindow;
  readonly periodSeconds: typeof lambdaPeriods[number];
  readonly metric: LambdaMetric;
  readonly statistic: LambdaStatistic;
}
export interface LambdaLogQuery {
  readonly window: LambdaWindow;
  readonly limit: number;
  readonly category?: LambdaEventKind | undefined;
}

export function lambdaStatisticAllowed(metric: LambdaMetric, statistic: LambdaStatistic) {
  if (metric === "Duration") return statistic !== "Sum";
  if (metric === "ConcurrentExecutions") return statistic === "Maximum";
  return statistic === "Sum";
}

export function anchoredLambdaWindow(input: LambdaWindowInput, observedAt: string, periodSeconds = 60): LambdaWindow {
  if ("start" in input) return input;
  const periodMs = periodSeconds * 1000;
  const end = Math.floor(Date.parse(observedAt) / periodMs) * periodMs;
  return { start: new Date(end - input.minutes * lambdaMinuteMs).toISOString(), end: new Date(end).toISOString() };
}
