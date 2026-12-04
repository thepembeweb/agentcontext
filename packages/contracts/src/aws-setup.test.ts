import { describe, expect, it } from "vitest";
import { AwsSetupChange, AwsSetupCreate, AwsSetupPrincipal, awsAccessProfile } from "./aws-connector";

const input = { accountId: "012345678901",partition: "aws",accessProfile: awsAccessProfile,
  enabledRegions: ["us-east-1","af-south-1"],stackRegion: "eu-west-1",operationId: "caller-operation" };
describe("AWS setup contracts",() => {
  it("retains leading zeroes and requires a literal account string and commercial regions",() => {
    expect(AwsSetupCreate.parse(input).accountId).toBe(input.accountId);
    for (const accountId of [12345678901,"12345678901","012345678901\n"," 012345678901","1.234E+11","example-account","arn:aws:iam::012345678901:root"]) {
      expect(AwsSetupCreate.safeParse({ ...input,accountId }).success).toBe(false);
    }
    for (const regions of [[],["us-east-1","us-east-1"],["cn-north-1"],["us-gov-west-1"],["unknown"]]) {
      expect(AwsSetupCreate.safeParse({ ...input,enabledRegions: regions }).success).toBe(false);
    }
    expect(AwsSetupCreate.safeParse({ ...input,partition: "aws-cn" }).success).toBe(false);
    expect(AwsSetupCreate.safeParse({ ...input,stackRegion: "us-gov-west-1" }).success).toBe(false);
  });

  it("rejects verification, client-selected trust, wildcard log scopes and account replacement",() => {
    expect(AwsSetupCreate.safeParse({ ...input,trustedPrincipal: "*" }).success).toBe(false);
    expect(AwsSetupCreate.safeParse({ ...input,externalId: "user-value" }).success).toBe(false);
    expect(AwsSetupCreate.safeParse({ ...input,logFunctions: ["app*"] }).success).toBe(false);
    expect(AwsSetupChange.safeParse({ operation: "verify",expectedRevision: 1 }).success).toBe(false);
    expect(AwsSetupChange.safeParse({ operation: "configure",expectedRevision: 1, settings: { ...input,name: "Test",logFunctions: [] } }).success).toBe(false);
    for (const arn of ["*","arn:aws:iam::123456789012:root","arn:aws:sts::123456789012:assumed-role/test/session","arn:aws:iam::123456789012:role/*"]) {
      expect(AwsSetupPrincipal.safeParse(arn).success).toBe(false);
    }
  });
});
