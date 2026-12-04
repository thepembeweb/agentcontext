import { readFileSync } from "node:fs";
import { expect,it } from "vitest";
import { secretAdministration,secretInspection,secretResolution,secretRetirement } from "../src";

type Statement = { Effect: string; Action: string | string[]; Resource: string | { "Fn::Sub": string } };
const template = JSON.parse(readFileSync(new URL("../../../infra/secrets/workload-policies.json",import.meta.url),"utf8")) as {
  Resources: Record<string,{ Properties: { PolicyDocument: { Statement: Statement[] } } }>;
};
const settings = { mode: "local-test",environment: "test",region: "us-east-1",account: "123456789012" } as const;
it("keeps scoped write, exact-read, metadata reconciliation and cleanup capabilities separate",() => {
  const writer = secretAdministration(settings),reader = secretResolution(settings),inspector = secretInspection(settings),cleanup = secretRetirement(settings);
  try {
    expect(Object.keys(writer).sort()).toEqual(["close","store"]);
    expect(Object.keys(reader).sort()).toEqual(["close","readExact"]);
    expect(Object.keys(inspector).sort()).toEqual(["close","inspect"]);
    expect(Object.keys(cleanup).sort()).toEqual(["close","retire","scheduleDeletion"]);
  } finally { writer.close(); reader.close(); inspector.close(); cleanup.close(); }
});
it("declares orchestration denial and limits each allow to the account, environment and tenant namespace",() => {
  const rows = (role: string) => template.Resources[role]!.Properties.PolicyDocument.Statement;
  const granted = (role: string) => rows(role).filter(s => s.Effect === "Allow").flatMap(s => s.Action);
  expect(rows("OrchestrationPolicy")).toEqual([{ Effect: "Deny",Action: ["secretsmanager:GetSecretValue","secretsmanager:BatchGetSecretValue"],Resource: "*" }]);
  expect(granted("ActionPolicy")).toEqual(["secretsmanager:GetSecretValue"]);
  expect(granted("RecoveryPolicy")).toEqual(["secretsmanager:DescribeSecret","secretsmanager:ListSecretVersionIds"]);
  expect(granted("AdministrationPolicy")).not.toContain("secretsmanager:GetSecretValue");
  expect(granted("CleanupPolicy")).not.toContain("secretsmanager:GetSecretValue");
  for (const role of Object.keys(template.Resources)) {
    for (const row of rows(role).filter(s => s.Effect === "Allow")) {
      expect(row.Resource).toEqual({ "Fn::Sub": "arn:${AWS::Partition}:secretsmanager:${AWS::Region}:${AWS::AccountId}:secret:agentcontext/${Namespace}/${TenantHex}/*" });
    }
  }
});

it("grants optional KMS permissions only through regional Secrets Manager and the assigned tenant encryption context",() => {
  for (const [role,actions] of [["AdministrationPolicy",["kms:GenerateDataKey","kms:Decrypt"]],["ActionPolicy",["kms:Decrypt"]]] as const) {
    expect(template.Resources[role]!.Properties.PolicyDocument.Statement.at(-1)).toEqual({
      "Fn::If": ["UseCustomerKey",{ Effect: "Allow",Action: actions,Resource: { Ref: "KmsKeyArn" },Condition: {
        StringEquals: { "kms:ViaService": { "Fn::Sub": "secretsmanager.${AWS::Region}.${AWS::URLSuffix}" } },
        StringLike: { "kms:EncryptionContext:SecretARN": { "Fn::Sub": "arn:${AWS::Partition}:secretsmanager:${AWS::Region}:${AWS::AccountId}:secret:agentcontext/${Namespace}/${TenantHex}/*" } }
      } },{ Ref: "AWS::NoValue" }]
    });
  }
});
