import type { LambdaLogQuery, LambdaMetricQuery, LambdaResource } from "@agentcontext/domain";

export interface LambdaReadContext {
  readonly connectorId: string;
  readonly resource: LambdaResource;
  readonly capability: "lambda:configuration" | "cloudwatch:metrics" | "cloudwatch:logs";
  readonly observedAt: string;
  readonly attemptId: string;
  readonly operationKey: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

/** Results cross the raw schema boundary before any model-visible projection. */
export interface LambdaDataProvider {
  configuration(context: LambdaReadContext): Promise<unknown>;
  metrics(context: LambdaReadContext, query: LambdaMetricQuery): Promise<unknown>;
  logs(context: LambdaReadContext, query: LambdaLogQuery): Promise<unknown>;
}
