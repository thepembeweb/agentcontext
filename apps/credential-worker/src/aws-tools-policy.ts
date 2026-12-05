import { lambdaResource, type LambdaResource } from "@agentcontext/domain";

export const awsToolPermissions = {
  inventory: { action: "lambda:ListFunctions", resource: () => "*" },
  configuration: { action: "lambda:GetFunctionConfiguration", resource: (target: LambdaResource) => target.resourceId },
  metrics: { action: "cloudwatch:GetMetricStatistics", resource: () => "*" },
  logs: { action: "logs:FilterLogEvents", resource: (target: LambdaResource) =>
    `arn:aws:logs:${target.region}:${target.accountId}:log-group:${awsLambdaLogGroup(target.name)}:*` }
} as const;
export type AwsToolOperation = keyof typeof awsToolPermissions;
export type AwsToolFailureCode = "access-denied" | "invalid-request" | "invalid-response" | "response-limit" | "incomplete" |
  "unsupported-region" | "expired-session" | "throttled" | "missing-resource" | "unavailable" | "timeout" | "cancelled";
export class AwsToolFailure extends Error {
  constructor(readonly code: AwsToolFailureCode) { super(code); }
}
export function awsLambdaLogGroup(name: string) { return "/aws/lambda/" + name; }

export function awsToolPolicy(operation: AwsToolOperation, account: string, target: LambdaResource) {
  const exact = lambdaResource(target.resourceId, target.region);
  if (!exact || exact.accountId !== account || exact.accountId !== target.accountId || exact.name !== target.name)
    throw new AwsToolFailure("access-denied");
  const { action: Action, resource } = awsToolPermissions[operation];
  const Resource = resource(exact);
  const region = { "aws:RequestedRegion": exact.region };
  const policy = JSON.stringify({ Version: "2012-10-17", Statement: [
    { Effect: "Allow", Action, Resource, Condition: { StringEquals: region } },
    { Effect: "Deny", NotAction: [Action, "sts:GetCallerIdentity"], Resource: "*" },
    ...(Resource === "*" ? [] : [{ Effect: "Deny", Action, NotResource: Resource }]),
    { Effect: "Deny", Action, Resource: "*", Condition: { StringNotEquals: region } }
  ] });
  if (Buffer.byteLength(policy) > 2048) throw new AwsToolFailure("invalid-request");
  return policy;
}
