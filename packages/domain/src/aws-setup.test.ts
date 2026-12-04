import { describe, expect, it } from "vitest";
import { awsRoleArn, awsSetupConsoleUrl, awsSetupIdentity, renderAwsSetupTemplate } from "./index";

const config = { accountId: "012345678901",enabledRegions: ["us-east-1","af-south-1"],stackRegion: "eu-west-1",
  logFunctions: [],expectedRoleName: awsSetupIdentity("9".repeat(64)),trustedPrincipal: "arn:aws:iam::123456789012:role/action/runtime" };
type Policy = { PolicyName: string; PolicyDocument: { Statement: { Action: string[]; Resource: string | string[]; Condition: unknown }[] } };
function validateTemplate(template: string) {
  const doc = JSON.parse(template);
  expect(Object.keys(doc.Resources)).toEqual(["AgentContextRole"]);
  expect(doc.Resources.AgentContextRole.Type).toBe("AWS::IAM::Role");
  expect(doc.Resources.AgentContextRole.Condition).toBe("ExpectedDeployment");
  expect(doc.Resources.AgentContextRole.Properties).not.toHaveProperty("ManagedPolicyArns");
  return doc;
}
describe("Managed AWS setup CloudFormation v1",() => {
  it("pins one named role, the exact trusted workload, the deployment location and the protected parameter",() => {
    const template = renderAwsSetupTemplate(config), doc = validateTemplate(template);
    expect(config.expectedRoleName).toMatch(/^[A-Za-z][A-Za-z0-9-]{0,63}$/u);
    expect(awsRoleArn(config.accountId,config.expectedRoleName)).toBe(`arn:aws:iam::012345678901:role/agentcontext/${config.expectedRoleName}`);
    expect(doc.Parameters).toEqual({ ExternalId: { Type: "String",NoEcho: true,MinLength: 64,MaxLength: 64,AllowedPattern: "[a-f0-9]{64}" } });
    expect(doc.Conditions.ExpectedDeployment["Fn::And"]).toEqual([
      { "Fn::Equals": [{ Ref: "AWS::AccountId" }, config.accountId] },
      { "Fn::Equals": [{ Ref: "AWS::Region" }, config.stackRegion] },
      { "Fn::Equals": [{ Ref: "AWS::Partition" }, "aws"] }
    ]);
    expect(doc.Resources.AgentContextRole.Properties).toMatchObject({ RoleName: config.expectedRoleName, Path: "/agentcontext/",MaxSessionDuration: 3600,
      AssumeRolePolicyDocument: { Version: "2012-10-17",Statement: [{ Effect: "Allow",Principal: { AWS: config.trustedPrincipal },
        Action: "sts:AssumeRole",Condition: { StringEquals: { "sts:ExternalId": { Ref: "ExternalId" } } } }] } });
    expect(JSON.stringify(doc.Outputs)).not.toContain("ExternalId");
    expect(awsSetupConsoleUrl(config.stackRegion)).toBe("https://eu-west-1.console.aws.amazon.com/cloudformation/home?region=eu-west-1#/stacks/create");
  });

  it("grants only the approved reads, with exact log groups and regional constraints",() => {
    const required = validateTemplate(renderAwsSetupTemplate(config)).Resources.AgentContextRole.Properties.Policies as Policy[];
    expect(required).toHaveLength(1);
    const regionCondition = { StringEquals: { "aws:RequestedRegion": ["af-south-1","us-east-1"] } };
    expect(required[0]?.PolicyDocument.Statement).toEqual([
      { Effect: "Allow",Action: ["lambda:ListFunctions","cloudwatch:GetMetricStatistics"],Resource: "*",Condition: regionCondition },
      { Effect: "Allow",Action: ["lambda:GetFunctionConfiguration"],Resource: ["arn:aws:lambda:af-south-1:012345678901:function:*",
        "arn:aws:lambda:us-east-1:012345678901:function:*"],Condition: regionCondition }
    ]);
    const optional = { ...config,logFunctions: ["second","first"] };
    const policies = validateTemplate(renderAwsSetupTemplate(optional)).Resources.AgentContextRole.Properties.Policies as Policy[];
    expect(policies).toHaveLength(2);
    expect(policies[1]?.PolicyDocument.Statement).toEqual([{ Effect: "Allow",Action: ["logs:FilterLogEvents"],Condition: regionCondition,
      Resource: ["af-south-1","us-east-1"].flatMap(region => ["first","second"].map(name => `arn:aws:logs:${region}:012345678901:log-group:/aws/lambda/${name}:*`)) }]);
    expect(renderAwsSetupTemplate(optional)).toBe(renderAwsSetupTemplate({ ...optional,
      enabledRegions: [...optional.enabledRegions].reverse(),logFunctions: [...optional.logFunctions].reverse() }));
  });
});
