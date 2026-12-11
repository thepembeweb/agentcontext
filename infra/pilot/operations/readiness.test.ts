import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { approvalRecord, jsonSha256, proposalIdentity } from "../src/approval";
import { parsePilotConfig, roles, type PilotRole } from "../src/config";
import { fixtureCandidate as candidate, fixtureDate as now, reviewConfig as raw, synthesizeFixture } from "../test/synthesis";
import { buildReadinessManifest } from "./readiness";

const reviewed = JSON.parse(readFileSync(new URL("../review.template.json", import.meta.url), "utf8"));
const mongo = synthesizeFixture().toJSON();
const awsProvider = {
  kind: "aws-secrets-manager", namespace: "internal", tenantHex: Buffer.from(raw.mongo.organisationId).toString("hex")
};
const awsConfig = { ...raw, provider: {
  ...awsProvider, kmsKeyArn: "arn:aws:kms:" + raw.region + ":" + raw.account + ":key/00000000-0000-4000-8000-000000000000"
} };
const aws = synthesizeFixture(awsConfig).toJSON();
const proposed = {
  ...raw, approval: {
    mode: "approved", reference: "fixture-1", approvedBy: "Owner", cleanupOwner: "Cleanup",
    deploymentOperator: "Operator", deploymentRoleArn: "arn:aws:iam::" + raw.account + ":role/Pilot",
    startsOn: "2026-12-10", endsOn: "2026-12-12", estimatedMonthlyUsd: 100, approvedMonthlyUsd: 120,
    estimatedInitialUsd: 5, approvedInitialUsd: 10
  }
};
const locked = synthesizeFixture(proposed).toJSON();
const operators = { migrationUsername: "fixture_migrator", expenseOwner: "Fixture Owner" };
const build = (config: unknown = raw, template: unknown = mongo, inputs: unknown = operators) =>
  buildReadinessManifest(config, template, candidate, inputs, now);

function taskId(template: typeof mongo, role: PilotRole) {
  const id = Object.keys(template.Resources).find(key =>
    template.Resources[key].Type === "AWS::ECS::TaskDefinition" &&
    template.Resources[key].Properties.Family.endsWith("-" + role));
  assert.ok(id, "Expected a task definition for " + role);
  return id;
}

function task(template: typeof mongo, role: PilotRole) {
  return template.Resources[taskId(template, role)].Properties;
}

function service(template: typeof mongo, role: PilotRole) {
  const item = Object.values<{ Type: string; Properties: { ServiceName?: string; DesiredCount: number;
    TaskDefinition: { Ref: string }; Tags: Array<{ Key: string; Value: string }> } }>(template.Resources)
    .find(entry => entry.Type === "AWS::ECS::Service" && entry.Properties.ServiceName?.endsWith("-" + role));
  assert.ok(item, "Expected a service for " + role);
  return item.Properties;
}

function setEnv(template: typeof mongo, role: PilotRole, name: string, value: string) {
  const env: Array<{ Name: string; Value: unknown }> = task(template, role).ContainerDefinitions[0].Environment;
  const existing = env.find(entry => entry.Name === name);
  if (existing) existing.Value = value;
  else env.push({ Name: name, Value: value });
}

test("genuine MongoDB synthesis and reviewed template preserve the workload and migration inventories", () => {
  const report = build();
  const config = parsePilotConfig(raw, now);
  assert.equal(report.evidenceSource, "synthetic-review");
  assert.equal(report.selectedConnectorSecretProvider, "mongodb");
  assert.deepEqual({ candidate: report.candidate, configSha256: report.configSha256, stackName: report.stackName },
    proposalIdentity(config, candidate));
  assert.equal(report.lockedTemplateSha256, jsonSha256(mongo));
  assert.equal(build(raw, reviewed).lockedTemplateSha256, jsonSha256(reviewed));
  assert.deepEqual(report.workloads.map(workload => workload.role), [...roles]);
  assert.equal(new Set(report.workloads.flatMap(workload => [
    workload.taskRoleLogicalId, workload.executionRoleLogicalId
  ])).size, 8);
  assert.equal(new Set([...report.workloads.map(workload => workload.mongo.username), report.mongo.migrationUsername]).size, 5);
  assert.equal(report.workloads[0]?.image, config.workloads.api.image);
  assert.equal(report.resourceInventory.length, Object.keys(mongo.Resources).length);
  assert.equal(report.mongo.expectedVersion, 14);
  assert.deepEqual(report.mongo.migrations.map(({ version }) => version), Array.from({ length: 14 }, (_, i) => i + 1));
  assert.match(report.mongo.migrations[0]!.checksum, /^[0-9a-f]{64}$/u);
  assert.deepEqual(build(), report);
});

test("genuine AWS Secrets Manager synthesis matches with and without a KMS reference", () => {
  const withoutKms = { ...raw, provider: awsProvider };
  const withoutKmsTemplate = synthesizeFixture(withoutKms).toJSON();
  for (const [config, template] of [[awsConfig, aws], [withoutKms, withoutKmsTemplate]]) {
    const report = build(config, template);
    assert.equal(report.selectedConnectorSecretProvider, "aws-secrets-manager");
    assert.equal(report.lockedTemplateSha256, jsonSha256(template));
    assert.equal(report.configSha256, jsonSha256(parsePilotConfig(config, now)));
  }
  assert.throws(() => build(withoutKms, aws), /environment metadata/u);
  assert.throws(() => build(awsConfig, withoutKmsTemplate), /environment metadata/u);
});

test("canonical MongoDB grants reflect workload and provider distinctions", () => {
  const grant = (report: ReturnType<typeof build>, workload: string, collection: string) =>
    report.workloads.find(entry => entry.role === workload)?.mongo.privileges
      .find(entry => entry.resource.collection === collection)?.actions;
  const mongoReport = build();
  assert.deepEqual(grant(mongoReport, "api", "iam_credentials"), ["find", "insert", "update"]);
  assert.deepEqual(grant(mongoReport, "execution", "iam_credentials"), ["find"]);
  assert.deepEqual(grant(mongoReport, "publisher", "exec_outbox"), ["find", "update"]);
  assert.deepEqual(grant(mongoReport, "credential", "secret_material"), ["find"]);
  assert.equal(grant(build(awsConfig, aws), "credential", "secret_material"), undefined);
  assert.equal(grant(mongoReport, "execution", "secret_material"), undefined);
});

test("a synthesized approved-mode template preserves exact proposal binding and all 17 unavailable gates", () => {
  const report = build(proposed, locked);
  const record = approvalRecord(proposed, locked, candidate, now);
  assert.equal(report.evidenceSource, "offline-proposal");
  assert.equal(report.candidate, record.candidate);
  assert.equal(report.configSha256, record.configSha256);
  assert.equal(report.lockedTemplateSha256, record.proposalSha256);
  assert.equal(report.budget?.approvedMonthlyUsd, 120);
  assert.equal(report.deploymentOperator, "Operator");
  assert.equal(report.cleanupOwner, "Cleanup");
  for (const generated of [build(), build(awsConfig, aws), report]) {
    assert.equal(generated.deploymentReady, false);
    assert.equal(generated.protectedExternalDispatch, "disabled");
    assert.equal(generated.mongo.currentVersion, null);
    assert.equal(generated.outstandingAcceptanceGates.length, 17);
    assert.ok(generated.outstandingAcceptanceGates.every(gate => gate.evidence === "unavailable"));
    assert.ok(generated.outstandingAcceptanceGates.some(gate => gate.id === "deployed-fargate-isolation"));
    assert.ok(generated.workloads.every(workload =>
      workload.imageProvenance === "unavailable" && workload.securityScanDisposition === "unavailable"));
  }
  assert.throws(() => build(proposed), /intact/u);
  assert.throws(() => build(raw, locked), /review-only/u);
  assert.throws(() => build(proposed, locked, { ...operators, deploymentReady: true, evidence: "actual" }), /migration username/u);
  assert.throws(() => buildReadinessManifest(proposed, locked, "b".repeat(40), operators, now), /does not match/u);
  assert.throws(() => build({ ...proposed, approval: { ...proposed.approval, cleanupOwner: "Other Owner" } }, locked),
    /does not match/u);
});

test("rejects genuine template and configuration pairs from different providers", () => {
  assert.throws(() => build(raw, aws), /provider differs/u);
  assert.throws(() => build(awsConfig, mongo), /provider differs/u);
  const forged = structuredClone(mongo);
  forged.Outputs.SelectedSecretProvider.Value = "aws-secrets-manager";
  assert.throws(() => build(awsConfig, forged), /environment metadata/u);
});

for (const [config, template, name, value] of [
  [raw, mongo, "SECRET_MANAGEMENT_PROVIDER", "aws-secrets-manager"],
  [raw, mongo, "SECRET_ACTIVE_KEY_ID", "incorrect-key"],
  [raw, mongo, "PILOT_VAULT_KEYS", "[]"],
  [raw, mongo, "PILOT_RECEIPT_KEY", "{}"],
  [raw, mongo, "CREDENTIAL_NAMESPACE", "internal"],
  [awsConfig, aws, "CREDENTIAL_NAMESPACE", "elsewhere"],
  [awsConfig, aws, "CREDENTIAL_REGION", "us-west-2"],
  [awsConfig, aws, "CREDENTIAL_AWS_ACCOUNT", "123456789012"],
  [awsConfig, aws, "CREDENTIAL_KMS_KEY", "different-key-reference"],
  [awsConfig, aws, "SECRET_ACTIVE_KEY_ID", "unexpected-key"],
  [awsConfig, aws, "PILOT_VAULT_KEYS", "[]"],
  [awsConfig, aws, "PILOT_RECEIPT_KEY", "{}"]
] as const) {
  test("rejects changed " + config.provider.kind + " credential environment metadata for " + name, () => {
    const changed = structuredClone(template);
    setEnv(changed, "credential", name, value);
    assert.throws(() => build(config, changed), /environment metadata/u);
  });
}

for (const [name, value] of [
  ["MONGODB_EXPECTED_USERNAME", "wrong_runtime"],
  ["MONGODB_DATABASE", "wrong_db"],
  ["MONGODB_ENVIRONMENT", "test"],
  ["AGENTCONTEXT_ORGANISATION_ID", "wrong-org"],
  ["AGENTCONTEXT_PILOT", "false"]
] as const) {
  test("rejects changed API workload environment metadata for " + name, () => {
    const changed = structuredClone(mongo);
    setEnv(changed, "api", name, value);
    assert.throws(() => build(raw, changed), /environment metadata/u);
  });
}

for (const [name, mutate, expected] of [
  ["a swapped MongoDB bootstrap reference", (template: typeof mongo) => {
    const api = task(template, "api").ContainerDefinitions[0];
    const execution = task(template, "execution").ContainerDefinitions[0];
    [api.Secrets, execution.Secrets] = [execution.Secrets, api.Secrets];
  }, /bootstrap reference/u],
  ["a different MongoDB bootstrap version", (template: typeof mongo) => {
    const secret = task(template, "api").ContainerDefinitions[0].Secrets[0];
    secret.ValueFrom = secret.ValueFrom.replace(/::[^:]+$/u, "::" + "0".repeat(32));
  }, /bootstrap reference/u],
  ["a different pilot environment tag", (template: typeof mongo) => {
    const tag = service(template, "api").Tags.find(entry => entry.Key === "Environment");
    assert.ok(tag);
    tag.Value = "foreign";
  }, /environment tag/u],
  ["a different image digest", (template: typeof mongo) => {
    const parts = task(template, "api").ContainerDefinitions[0].Image["Fn::Join"][1];
    parts[2] = parts[2].replace(/sha256:[a-f0-9]+$/u, "sha256:" + "0".repeat(64));
  }, /image or capacity/u],
  ["different CPU", (template: typeof mongo) => { task(template, "api").Cpu = "8192"; }, /image or capacity/u],
  ["different memory", (template: typeof mongo) => { task(template, "api").Memory = "65536"; }, /image or capacity/u],
  ["different desired capacity", (template: typeof mongo) => { service(template, "api").DesiredCount = 10; }, /image or capacity/u],
  ["a wrong container name", (template: typeof mongo) => { task(template, "api").ContainerDefinitions[0].Name = "unexpected"; },
    /image or capacity/u],
  ["a service referencing another workload's task definition", (template: typeof mongo) => {
    service(template, "api").TaskDefinition.Ref = taskId(template, "execution");
  }, /matching service/u],
  ["a shared task role", (template: typeof mongo) => {
    task(template, "api").TaskRoleArn = task(template, "execution").TaskRoleArn;
  }, /distinct CloudFormation/u],
  ["a shared execution role", (template: typeof mongo) => {
    task(template, "api").ExecutionRoleArn = task(template, "execution").ExecutionRoleArn;
  }, /distinct CloudFormation/u],
  ["a role shared between task and execution", (template: typeof mongo) => {
    task(template, "api").ExecutionRoleArn = task(template, "api").TaskRoleArn;
  }, /distinct CloudFormation/u],
  ["a missing task definition", (template: typeof mongo) => { delete template.Resources[taskId(template, "api")]; }, /exactly four/u],
  ["a duplicate workload family", (template: typeof mongo) => {
    task(template, "api").Family = task(template, "execution").Family;
  }, /unique task family/u],
  ["an unlocked template", (template: typeof mongo) => {
    template.Parameters.DeploymentApproval.AllowedValues.push("owner-approved");
  }, /intact, locked/u]
] as const) {
  test("rejects " + name, () => {
    const changed = structuredClone(mongo);
    mutate(changed);
    assert.throws(() => build(raw, changed), expected);
  });
}

test("rejects a migration identity matching a workload and duplicate workload usernames", () => {
  assert.throws(() => build(raw, mongo, { ...operators, migrationUsername: raw.mongo.identities.api.username }), /separate/u);
  assert.throws(() => build({ ...raw, mongo: { ...raw.mongo, identities: {
    ...raw.mongo.identities, publisher: { ...raw.mongo.identities.publisher, username: raw.mongo.identities.api.username }
  } } }), /distinct workload username/u);
});
