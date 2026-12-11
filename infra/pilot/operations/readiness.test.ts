import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { approvalRecord, jsonSha256, proposalIdentity } from "../src/approval";
import { parsePilotConfig, roles } from "../src/config";
import { buildReadinessManifest } from "./readiness";

const loadFixture = (name: string) => JSON.parse(readFileSync(new URL("../" + name, import.meta.url), "utf8"));
const raw = loadFixture("review.json");
const locked = loadFixture("review.template.json");
const candidate = "a".repeat(40);
const now = new Date("2026-12-11T12:00:00Z");
const operators = { migrationUsername: "fixture_migrator", expenseOwner: "Fixture Owner" };
const build = (config: unknown = raw, template: unknown = locked, inputs: unknown = operators) =>
  buildReadinessManifest(config, template, candidate, inputs, now);

test("offline review preserves digests, four distinct workload identities and ordered immutable migrations", () => {
  const report = build();
  const config = parsePilotConfig(raw, now);
  assert.equal(report.evidenceSource, "synthetic-review");
  assert.equal(report.configSha256, jsonSha256(config));
  assert.equal(report.lockedTemplateSha256, jsonSha256(locked));
  assert.deepEqual(report.workloads.map(workload => workload.role), [...roles]);
  assert.equal(new Set(report.workloads.flatMap(workload => [
    workload.taskRoleLogicalId, workload.executionRoleLogicalId
  ])).size, 8);
  assert.equal(new Set([...report.workloads.map(workload => workload.mongo.username), report.mongo.migrationUsername]).size, 5);
  assert.equal(report.workloads[0]?.image, config.workloads.api.image);
  assert.equal(report.resourceInventory.length, Object.keys(locked.Resources).length);
  assert.equal(report.mongo.expectedVersion, 14);
  assert.deepEqual(report.mongo.migrations.map(({ version }) => version), Array.from({ length: 14 }, (_, i) => i + 1));
  assert.match(report.mongo.migrations[0]!.checksum, /^[0-9a-f]{64}$/u);
  assert.deepEqual(build(), report);
});

test("expected grants use accepted workload and selected-provider distinctions", () => {
  const grant = (report: ReturnType<typeof build>, workload: string, collection: string) =>
    report.workloads.find(entry => entry.role === workload)?.mongo.privileges
      .find(entry => entry.resource.collection === collection)?.actions;
  const mongoReport = build();
  assert.deepEqual(grant(mongoReport, "api", "iam_credentials"), ["find", "insert", "update"]);
  assert.deepEqual(grant(mongoReport, "execution", "iam_credentials"), ["find"]);
  assert.deepEqual(grant(mongoReport, "publisher", "exec_outbox"), ["find", "update"]);
  assert.deepEqual(grant(mongoReport, "credential", "secret_material"), ["find"]);
  const awsReport = build({
    ...raw,
    provider: { kind: "aws-secrets-manager", namespace: "internal", tenantHex: Buffer.from(raw.mongo.organisationId).toString("hex") }
  }, { ...locked, Outputs: { ...locked.Outputs, SelectedSecretProvider: { Value: "aws-secrets-manager" } } });
  assert.equal(grant(awsReport, "credential", "secret_material"), undefined);
  assert.equal(grant(mongoReport, "execution", "secret_material"), undefined);
});

test("missing and fake evidence cannot advance a gate even with approved-mode inputs", () => {
  const proposed = {
    ...raw, approval: {
      mode: "approved", reference: "fixture-1", approvedBy: "Owner", cleanupOwner: "Cleanup",
      deploymentOperator: "Operator", deploymentRoleArn: `arn:aws:iam::${raw.account}:role/Pilot`,
      startsOn: "2026-12-10", endsOn: "2026-12-12", estimatedMonthlyUsd: 100, approvedMonthlyUsd: 120,
      estimatedInitialUsd: 5, approvedInitialUsd: 10
    }
  };
  const template = { ...locked, Metadata: { PilotProposal: proposalIdentity(parsePilotConfig(proposed, now), candidate) } };
  const report = build(proposed, template);
  assert.equal(report.evidenceSource, "offline-proposal");
  assert.equal(report.lockedTemplateSha256, approvalRecord(proposed, template, candidate, now).proposalSha256);
  assert.equal(report.budget?.approvedMonthlyUsd, 120);
  assert.equal(report.deploymentOperator, "Operator");
  for (const generated of [build(), report]) {
    assert.equal(generated.deploymentReady, false);
    assert.equal(generated.protectedExternalDispatch, "disabled");
    assert.equal(generated.mongo.currentVersion, null);
    assert.ok(generated.outstandingAcceptanceGates.every(gate => gate.evidence === "unavailable"));
    assert.ok(generated.outstandingAcceptanceGates.some(gate => gate.id === "deployed-fargate-isolation"));
    assert.ok(generated.workloads.every(workload =>
      workload.imageProvenance === "unavailable" && workload.securityScanDisposition === "unavailable"));
  }
  assert.throws(() => build(proposed), /does not match|intact/u);
  assert.throws(() => build(proposed, template, { ...operators, evidence: "actual" }), /migration username/u);
  assert.throws(() => build({ ...proposed, deployment: "different" }, template), /does not match|bootstrap/u);
});

test("duplicate database identities, shared AWS roles and malformed or unlocked templates fail closed", () => {
  assert.throws(() => build(raw, locked, { ...operators, migrationUsername: raw.mongo.identities.api.username }), /separate/u);
  assert.throws(() => build({ ...raw, mongo: { ...raw.mongo, identities: {
    ...raw.mongo.identities, publisher: { ...raw.mongo.identities.publisher, username: raw.mongo.identities.api.username }
  } } }), /distinct workload username/u);
  const changed = structuredClone(locked);
  const definitions = Object.values<{ Type: string; Properties: { TaskRoleArn: unknown } }>(changed.Resources)
    .filter(entry => entry.Type === "AWS::ECS::TaskDefinition");
  definitions[1]!.Properties.TaskRoleArn = definitions[0]!.Properties.TaskRoleArn;
  assert.throws(() => build(raw, changed), /distinct CloudFormation/u);
  assert.throws(() => build(raw, { ...locked, Resources: {} }), /intact/u);
  assert.throws(() => build({ ...raw, workloads: {
    ...raw.workloads, api: { ...raw.workloads.api, desired: 0 }
  } }), /image or capacity/u);
  assert.throws(() => build(raw, { ...locked, Outputs: {} }), /provider differs/u);
  changed.Parameters.DeploymentApproval.AllowedValues.push("owner-approved");
  assert.throws(() => build(raw, changed), /locked/u);
});
