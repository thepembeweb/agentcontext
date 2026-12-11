import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { approvalRecord, authorizeDeployment, canonicalJson, jsonSha256, proposalIdentity } from "../src/approval";
import { parsePilotConfig } from "../src/config";

const raw = JSON.parse(readFileSync(new URL("../review.json", import.meta.url), "utf8"));
const locked = JSON.parse(readFileSync(new URL("../review.template.json", import.meta.url), "utf8"));
const candidate = "1".repeat(40);
const now = new Date("2026-12-10T00:00:00Z");
const rawConfig = {
  ...raw,
  approval: {
    mode: "approved", reference: "change-720", approvedBy: "Owner", cleanupOwner: "Cleanup",
    deploymentOperator: "PilotOperator", deploymentRoleArn: `arn:aws:iam::${raw.account}:role/Pilot`,
    startsOn: "2026-12-10", endsOn: "2026-12-20",
    estimatedMonthlyUsd: 60, approvedMonthlyUsd: 70, estimatedInitialUsd: 10, approvedInitialUsd: 15
  }
};

function proposalFor(config: unknown, commit = candidate) {
  return {
    ...locked,
    Metadata: { ...locked.Metadata, PilotProposal: proposalIdentity(parsePilotConfig(config, now), commit) }
  };
}
const proposal = proposalFor(rawConfig);
const record = approvalRecord(rawConfig, proposal, candidate, now);
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const evidence = {
  rawConfig, proposal, candidate, record, now,
  trustedPublicKey: publicKey.export({ type: "spki", format: "pem" }) as string,
  signature: sign(null, Buffer.from(canonicalJson(record)), privateKey)
};

test("canonical identity ignores JSON object order and keeps array order and effective defaults", () => {
  assert.equal(canonicalJson({ b: { y: 2, x: 1 }, a: [0, 1] }), '{"a":[0,1],"b":{"x":1,"y":2}}');
  assert.equal(jsonSha256({ a: 1, b: 2 }), jsonSha256({ b: 2, a: 1 }));
  assert.notEqual(jsonSha256([1, 2]), jsonSha256([2, 1]));
  const explicit = { ...rawConfig, network: { ...rawConfig.network, mongoPort: 27017 } };
  assert.equal(jsonSha256(parsePilotConfig(explicit, now)), record.configSha256);
});

test("signed approval binds the unlocked copy to the exact proposal with resources unchanged", () => {
  const approved = authorizeDeployment(evidence);
  assert.match(approved.parameterValue, /^approved-[a-f0-9]{64}$/u);
  assert.deepEqual(approved.template.Resources, proposal.Resources);
  assert.deepEqual(approved.template.Outputs, proposal.Outputs);
  assert.deepEqual(approved.template.Parameters.DeploymentApproval.AllowedValues, ["review-only", approved.parameterValue]);
  assert.deepEqual(approved.template.Rules.RequireOwnerApproval.Assertions[0]?.Assert,
    { "Fn::Equals": [{ Ref: "DeploymentApproval" }, approved.parameterValue] });
  assert.deepEqual(proposal.Parameters.DeploymentApproval.AllowedValues, ["review-only"]);
});

test("review-only, missing, invalid, not-yet-valid and expired owner evidence fail closed", () => {
  assert.throws(() => authorizeDeployment({ ...evidence, rawConfig: raw, proposal: locked }), /Review-only/u);
  assert.throws(() => authorizeDeployment({ ...evidence, record: undefined }), /approval record/u);
  assert.throws(() => authorizeDeployment({ ...evidence, signature: Buffer.alloc(64) }), /signature/u);
  const otherKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }) as string;
  assert.throws(() => authorizeDeployment({ ...evidence, trustedPublicKey: otherKey }), /signature/u);
  assert.throws(() => authorizeDeployment({ ...evidence, now: new Date("2026-12-09T00:00:00Z") }), /not yet valid/u);
  assert.throws(() => authorizeDeployment({ ...evidence, now: new Date("2026-12-21T00:00:00Z") }), /expired/u);
  assert.throws(() => authorizeDeployment({ ...evidence, rawConfig: { ...rawConfig,
    approval: { ...rawConfig.approval, estimatedMonthlyUsd: 71 } } }), /exceed/u);
});

test("candidate, template, image, account, region, provider, capacity, network and operator changes invalidate the original record", () => {
  const otherSha = "2".repeat(40);
  assert.throws(() => authorizeDeployment({ ...evidence, candidate: otherSha, proposal: proposalFor(rawConfig, otherSha) }), /approval record/u);
  const altered = { ...proposal, Resources: { ...proposal.Resources, Unexpected: { Type: "AWS::S3::Bucket" } } };
  assert.throws(() => authorizeDeployment({ ...evidence, proposal: altered }), /approval record/u);
  const variants = [
    { ...rawConfig, provider: { kind: "aws-secrets-manager", namespace: "internal", tenantHex: Buffer.from(rawConfig.mongo.organisationId).toString("hex") } },
    { ...rawConfig, workloads: { ...rawConfig.workloads, api: { ...rawConfig.workloads.api,
      image: rawConfig.workloads.api.image.replace(/@sha256:.+$/u, "@sha256:" + "f".repeat(64)) } } },
    { ...rawConfig, workloads: { ...rawConfig.workloads, api: { ...rawConfig.workloads.api, desired: 0 } } },
    { ...rawConfig, network: { ...rawConfig.network, mongoPort: 27018 } },
    { ...rawConfig, approval: { ...rawConfig.approval, deploymentOperator: "OtherOperator" } },
    JSON.parse(JSON.stringify(rawConfig).replaceAll(rawConfig.account, "333344445555")),
    JSON.parse(JSON.stringify(rawConfig).replaceAll(rawConfig.region, "us-west-2"))
  ];
  for (const changed of variants) {
    assert.throws(() => authorizeDeployment({ ...evidence, rawConfig: changed }), /proposal does not match/u);
    assert.throws(() => authorizeDeployment({ ...evidence, rawConfig: changed, proposal: proposalFor(changed) }), /approval record/u);
  }
});
