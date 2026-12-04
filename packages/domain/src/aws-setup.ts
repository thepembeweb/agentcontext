/** V1 has one role, one stack, and one protected parameter supplied by the customer administrator. */
export const awsSetupTemplateVersion = "aws-managed-lambda-readonly-v1" as const;
export const awsSetupRolePath = "/agentcontext/" as const;
export const awsSetupPageSize = 50;
export const awsSetupName = "AWS Lambda Insights";

interface AwsSetupSettings<Region extends string> {
  name: string;
  enabledRegions: readonly Region[];
  stackRegion: Region;
  logFunctions: readonly string[];
}

export function normalizeAwsSetupSettings<Region extends string>(settings: AwsSetupSettings<Region>) {
  const { name,enabledRegions,stackRegion,logFunctions } = settings;
  return { name,enabledRegions: [...enabledRegions].sort(),stackRegion,logFunctions: [...logFunctions].sort() };
}

export function awsSetupScopeChanged(before: AwsSetupSettings<string>,after: AwsSetupSettings<string>) {
  const scope = ({ enabledRegions,stackRegion,logFunctions }: AwsSetupSettings<string>) => JSON.stringify([enabledRegions,stackRegion,logFunctions]);
  return scope(before) !== scope(after);
}

interface AwsTemplateConfiguration {
  accountId: string;
  enabledRegions: readonly string[];
  stackRegion: string;
  logFunctions: readonly string[];
  expectedRoleName: string;
  trustedPrincipal: string;
}

export function renderAwsSetupTemplate(config: AwsTemplateConfiguration) {
  const regions = [...config.enabledRegions].sort();
  const functions = [...config.logFunctions].sort();
  const regionalRead = { StringEquals: { "aws:RequestedRegion": regions } };
  const permissions = [
    { Effect: "Allow", Action: ["lambda:ListFunctions", "cloudwatch:GetMetricStatistics"], Resource: "*", Condition: regionalRead },
    { Effect: "Allow", Action: ["lambda:GetFunctionConfiguration"],
      Resource: regions.map(region => `arn:aws:lambda:${region}:${config.accountId}:function:*`), Condition: regionalRead }
  ];
  const policies = [{ PolicyName: "LambdaCloudWatchReadV1", PolicyDocument: { Version: "2012-10-17", Statement: permissions } }];
  if (functions.length) policies.push({ PolicyName: "SelectedLambdaLogsReadV1", PolicyDocument: { Version: "2012-10-17", Statement: [{
    Effect: "Allow", Action: ["logs:FilterLogEvents"], Condition: regionalRead,
    Resource: regions.flatMap(region => functions.map(name => `arn:aws:logs:${region}:${config.accountId}:log-group:/aws/lambda/${name}:*`))
  }] } });
  return `${JSON.stringify({
    AWSTemplateFormatVersion: "2010-09-09",
    Description: `AgentContext ${awsSetupTemplateVersion}. Deploy only in account ${config.accountId}, region ${config.stackRegion}.`,
    Parameters: { ExternalId: { Type: "String", NoEcho: true, MinLength: 64, MaxLength: 64, AllowedPattern: "[a-f0-9]{64}" } },
    Conditions: { ExpectedDeployment: { "Fn::And": [
      { "Fn::Equals": [{ Ref: "AWS::AccountId" }, config.accountId] },
      { "Fn::Equals": [{ Ref: "AWS::Region" }, config.stackRegion] },
      { "Fn::Equals": [{ Ref: "AWS::Partition" }, "aws"] }
    ] } },
    Resources: { AgentContextRole: { Type: "AWS::IAM::Role", Condition: "ExpectedDeployment", Properties: {
      RoleName: config.expectedRoleName, Path: awsSetupRolePath, MaxSessionDuration: 3600,
      AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { AWS: config.trustedPrincipal },
        Action: "sts:AssumeRole", Condition: { StringEquals: { "sts:ExternalId": { Ref: "ExternalId" } } } }] },
      Policies: policies
    } } },
    Outputs: {
      RoleArn: { Condition: "ExpectedDeployment", Value: { "Fn::GetAtt": ["AgentContextRole", "Arn"] } },
      RoleName: { Condition: "ExpectedDeployment", Value: { Ref: "AgentContextRole" } },
      TemplateVersion: { Value: awsSetupTemplateVersion }, StackName: { Value: { Ref: "AWS::StackName" } }
    }
  }, null, 2)}\n`;
}

export function awsSetupConsoleUrl(region: string) {
  return `https://${region}.console.aws.amazon.com/cloudformation/home?region=${region}#/stacks/create`;
}

export function awsSetupIdentity(digest: string) {
  return `AgentContext-${digest.slice(0, 40)}`;
}
