import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bootstrapReferences, parsePilotConfig } from "../src/config";

export function sample() {
  return JSON.parse(readFileSync(new URL("../review.json", import.meta.url), "utf8"));
}

test("review configuration pins each workload and defaults to the explicit MongoDB vault", () => {
  const config = parsePilotConfig(sample());
  assert.equal(config.provider.kind, "mongodb");
  assert.equal(config.workloads.execution.desired, 0);
  assert.equal(config.mongo.connectMs, 5000);
});

test("unsafe config is rejected before constructing resources", () => {
  const invalid = [
    { account: "123" }, { region: "us-invalid-1" }, { provider: { kind: "unknown" } },
    { network: { ...sample().network, ingressCidr: "0.0.0.0/0" } },
    { network: { ...sample().network, mongoCidr: "10.42.0.0/24" } },
    { network: { ...sample().network, peerCidr: sample().network.vpcCidr } },
    { network: { ...sample().network, zones: ["us-east-1a", "us-east-1a"] } },
    { workloads: { ...sample().workloads, api: { ...sample().workloads.api, desired: 10 } } },
    { workloads: { ...sample().workloads, api: { ...sample().workloads.api, memoryMiB: 4096 } } },
    { workloads: { ...sample().workloads, api: { ...sample().workloads.api, image: "public.ecr.aws/example:latest" } } },
    { mongo: { ...sample().mongo, identities: { ...sample().mongo.identities, credential: sample().mongo.identities.api } } },
    { provider: { ...sample().provider, activeKeyId: "missing" } },
    { provider: { ...sample().provider, keys: [sample().provider.keys[0], sample().provider.keys[0]] } },
    { provider: { kind: "aws-secrets-manager", namespace: "internal", tenantHex: "11" } },
    { provider: { kind: "aws-secrets-manager", namespace: "internal", tenantHex: "11", keys: [] } }
  ];
  for (const patch of invalid) assert.throws(() => parsePilotConfig({ ...sample(), ...patch }));

  const raw = sample();
  for (const username of [raw.mongo.identities.api.username, "", "user:password", "UPPERCASE"]) {
    raw.mongo.identities.credential.username = username;
    assert.throws(() => parsePilotConfig(raw), /mongo\.identities\.credential\.username/u);
  }
  const secret = "mongodb://user:private-value@localhost/?tls=true";
  assert.throws(() => parsePilotConfig({ ...sample(), uri: secret }), error =>
    error instanceof Error && !error.message.includes(secret));
});

test("bootstrap inventory covers each MongoDB identity, every configured vault key and the receipt key", () => {
  const raw = sample();
  assert.equal(bootstrapReferences(parsePilotConfig(raw)).length, 6);
  const retained = { ...raw.provider.keys[0], id: "kek-v2", arn: raw.provider.keys[0].arn.replace("kek-v1", "kek-v2") };
  assert.equal(bootstrapReferences(parsePilotConfig({ ...raw, provider: {
    ...raw.provider, keys: [...raw.provider.keys, retained]
  } })).length, 7);
  assert.deepEqual(bootstrapReferences(parsePilotConfig({ ...raw, provider: {
    kind: "aws-secrets-manager", namespace: "internal", tenantHex: Buffer.from(raw.mongo.organisationId).toString("hex")
  } })), Object.values(raw.mongo.identities));
});

test("deployment approval requires in-account identity, unexpired approval and funded estimates", () => {
  const raw = sample();
  const approval = {
    mode: "approved", reference: "change-004", approvedBy: "Owner", cleanupOwner: "Operator",
    deploymentRoleArn: `arn:aws:iam::${raw.account}:role/ApprovedDeploy`, deploymentOperator: "PilotOperator",
    startsOn: "2026-12-10", endsOn: "2027-01-10",
    estimatedMonthlyUsd: 50, approvedMonthlyUsd: 75, estimatedInitialUsd: 10, approvedInitialUsd: 20
  };
  const now = new Date("2026-12-10T00:00:00Z");
  assert.equal(parsePilotConfig({ ...raw, approval }, now).approval.mode, "approved");
  for (const change of [{ approvedMonthlyUsd: 49 }, { approvedInitialUsd: 0 }, { endsOn: "2026-12-09" },
    { deploymentRoleArn: "arn:aws:iam::999988887777:role/Unapproved" }]) {
    assert.throws(() => parsePilotConfig({ ...raw, approval: { ...approval, ...change } }, now));
  }
});
