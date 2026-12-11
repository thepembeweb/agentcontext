import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { migrationInventory } from "../../../packages/adapters-mongodb/src/migrations";
import { pilotMongoUsername } from "../../../packages/adapters-mongodb/src/pilot-identity";
import { pilotMongoRole } from "../../../packages/adapters-mongodb/src/pilot-roles";
import { approvalRecord, currentCandidate, jsonSha256, parseLockedProposal, proposalIdentity } from "../src/approval";
import { parsePilotConfig, roles } from "../src/config";
import { mongoBootstrapValueFrom, workloadEnvironment } from "../src/workload-configuration";

const operatorInputs = z.object({
  migrationUsername: z.string().regex(pilotMongoUsername),
  expenseOwner: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,63}$/u)
}).strict();

const logicalId = z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/u);
const resource = z.object({ Type: z.string().regex(/^[A-Za-z0-9]+::[A-Za-z0-9]+::[A-Za-z0-9]+$/u) });
const reference = z.object({ Ref: logicalId }).strict();
const tags = z.array(z.object({ Key: z.string(), Value: z.string() }));
const roleReference = z.object({ "Fn::GetAtt": z.tuple([logicalId, z.literal("Arn")]) }).strict();
const task = resource.extend({
  Type: z.literal("AWS::ECS::TaskDefinition"),
  Properties: z.object({
    Family: z.string(),
    Cpu: z.string(),
    Memory: z.string(),
    Tags: tags,
    ContainerDefinitions: z.tuple([z.object({
      Name: z.string(), Image: z.unknown(),
      Environment: z.array(z.object({ Name: z.string(), Value: z.union([z.string(), reference]) }).strict()),
      Secrets: z.tuple([z.object({ Name: z.literal("MONGODB_URI"), ValueFrom: z.string() }).strict()])
    })]),
    TaskRoleArn: roleReference,
    ExecutionRoleArn: roleReference
  })
});

const service = resource.extend({
  Type: z.literal("AWS::ECS::Service"),
  Properties: z.object({
    ServiceName: z.string(), DesiredCount: z.number().int(), TaskDefinition: reference, Tags: tags
  })
});

const gates = {
  "independent-proposal-review": "before-authorization",
  "image-provenance": "before-authorization",
  "image-scan-disposition": "before-authorization",
  "sapporta-provenance": "before-authorization",
  "owner-deployment-authorization": "before-deployment",
  "secrets-manager-bootstrap-custody": "before-deployment",
  "read-only-environment-preflight": "before-deployment",
  "mongodb-workload-provisioning": "before-deployment",
  "mongodb-effective-grants": "before-deployment",
  "migration-compatibility-and-recovery-point": "before-deployment",
  "operational-budget-and-capacity-controls": "before-deployment",
  "deployed-fargate-isolation": "before-pilot-acceptance",
  "smoke-and-recovery-evidence": "before-pilot-acceptance",
  "adr-010-owner-decision": "before-protected-dispatch",
  "applicable-m6-connector-and-background-gates": "before-live-operation",
  "selected-provider-compatibility": "before-live-operation",
  "controlled-live-operation-authorization": "before-live-operation"
} as const;

// An offline report records expectations. Actual evidence is reviewed in its existing approval or acceptance procedure.
export function buildReadinessManifest(rawConfig: unknown, rawTemplate: unknown, candidate: string,
  rawOperatorInputs: unknown, now: Date) {
  const config = parsePilotConfig(rawConfig, now);
  const inputs = operatorInputs.safeParse(rawOperatorInputs);
  if (!inputs.success) throw new Error("Expected a migration username and named expense owner");

  const template = parseLockedProposal(rawTemplate);
  const identity = proposalIdentity(config, candidate);
  const approval = config.approval.mode === "approved" ? config.approval : null;
  if (approval) approvalRecord(rawConfig, rawTemplate, candidate, now);
  else if (template.Metadata?.PilotProposal) throw new Error("Expected a review-only template");

  const resources = z.record(logicalId, resource).safeParse(template.Resources);
  if (!resources.success) throw new Error("Invalid CloudFormation resource inventory");
  const selectedProvider = z.object({ Value: z.string() }).safeParse(template.Outputs.SelectedSecretProvider);
  if (selectedProvider.data?.Value !== config.provider.kind) throw new Error("Template secret provider differs from the configuration");
  const inventory = Object.entries(template.Resources);
  const tasks = inventory.filter(([id]) => resources.data[id]?.Type === "AWS::ECS::TaskDefinition")
    .map(([id, value]) => ({ id, definition: task.safeParse(value) }));
  const services = inventory.filter(([id]) => resources.data[id]?.Type === "AWS::ECS::Service")
    .map(([, value]) => service.safeParse(value));
  if (tasks.length !== roles.length || services.length !== roles.length) {
    throw new Error("Expected exactly four task definitions and services");
  }

  const roleIds = new Set<string>();
  const workloads = roles.map(role => {
    const family = identity.stackName + "-" + role;
    const matching = tasks.filter(({ definition }) => definition.success && definition.data.Properties.Family === family);
    const [taskEntry] = matching;
    if (matching.length !== 1 || !taskEntry?.definition.success) throw new Error("Expected a unique task family for " + role);
    const definition = taskEntry.definition.data.Properties;
    const { TaskRoleArn, ExecutionRoleArn, Cpu, Memory, ContainerDefinitions: [container] } = definition;
    const { image, desired, cpu, memoryMiB } = config.workloads[role];
    const prefix = `${config.account}.dkr.ecr.${config.region}.`;
    const imagePath = image.slice(image.indexOf("/"));
    const expectedImage = { "Fn::Join": ["", [prefix, { Ref: "AWS::URLSuffix" }, imagePath]] };
    const matchingServices = services.filter(result => result.success && result.data.Properties.ServiceName === family);
    const [deployedService] = matchingServices;
    if (matchingServices.length !== 1 || !deployedService?.success ||
        deployedService.data.Properties.TaskDefinition.Ref !== taskEntry.id) {
      throw new Error("Expected the matching service to reference the task definition for " + role);
    }
    if (deployedService.data.Properties.DesiredCount !== desired || Cpu !== String(cpu) || Memory !== String(memoryMiB) ||
        container.Name !== role || container.Image === undefined || jsonSha256(container.Image) !== jsonSha256(expectedImage)) {
      throw new Error("Template workload image or capacity differs from the configuration");
    }
    for (const workloadTags of [definition.Tags, deployedService.data.Properties.Tags]) {
      const environment = workloadTags.filter(tag => tag.Key === "Environment");
      if (environment.length !== 1 || environment[0]?.Value !== config.environment) {
        throw new Error("Template pilot environment tag differs from the configuration for " + role);
      }
    }
    const expectedEnvironment = workloadEnvironment(config, role, {
      queueUrl: { type: "AWS::SQS::Queue" }, deadLetterQueueUrl: { type: "AWS::SQS::Queue" },
      artifactBucket: { type: "AWS::S3::Bucket" }
    });
    const actualEnvironment = new Map(container.Environment.map(({ Name, Value }) => [Name, Value]));
    if (actualEnvironment.size !== container.Environment.length ||
        actualEnvironment.size !== Object.keys(expectedEnvironment).length) {
      throw new Error("Unexpected, missing or duplicate workload environment metadata for " + role);
    }
    for (const [name, expected] of Object.entries(expectedEnvironment)) {
      const actual = actualEnvironment.get(name);
      const matches = typeof expected === "string" ? actual === expected :
        typeof actual === "object" && resources.data[actual.Ref]?.Type === expected.type;
      if (!matches) throw new Error("Template workload environment metadata differs for " + role + " (" + name + ")");
    }
    if (container.Secrets[0].ValueFrom !== mongoBootstrapValueFrom(config.mongo.identities[role])) {
      throw new Error("Template MongoDB bootstrap reference differs from the configuration for " + role);
    }
    const [taskRoleLogicalId] = TaskRoleArn["Fn::GetAtt"];
    const [executionRoleLogicalId] = ExecutionRoleArn["Fn::GetAtt"];
    for (const id of [taskRoleLogicalId, executionRoleLogicalId]) {
      if (roleIds.has(id) || resources.data[id]?.Type !== "AWS::IAM::Role") {
        throw new Error("Expected distinct CloudFormation task and execution roles");
      }
      roleIds.add(id);
    }
    const username = config.mongo.identities[role].username;
    if (username === inputs.data.migrationUsername) throw new Error("Migration username must be separate from all workloads");
    const policy = pilotMongoRole(config.mongo.database, role === "credential" ?
      { workload: role, provider: config.provider.kind } : { workload: role });
    return {
      role, family, taskRoleLogicalId, executionRoleLogicalId, desired, cpu, memoryMiB, image,
      imageDigest: image.slice(image.indexOf("@") + 1),
      imageProvenance: "unavailable", securityScanDisposition: "unavailable",
      mongo: { username, ...policy }
    } as const;
  });
  const migrations = migrationInventory();
  return {
    kind: "agentcontext-pilot-readiness-v1",
    evidenceSource: approval ? "offline-proposal" : "synthetic-review",
    deploymentReady: false,
    protectedExternalDispatch: "disabled",
    ...identity,
    lockedTemplateSha256: jsonSha256(template),
    account: config.account,
    region: config.region,
    selectedConnectorSecretProvider: config.provider.kind,
    workloads,
    mongo: {
      database: config.mongo.database,
      migrationUsername: inputs.data.migrationUsername,
      expectedVersion: migrations.at(-1)!.version,
      currentVersion: null,
      recoveryPoint: null,
      migrations
    },
    resourceInventory: Object.keys(resources.data).sort().map(logicalId => ({
      logicalId, type: resources.data[logicalId]!.Type
    })),
    budget: approval && {
      estimatedMonthlyUsd: approval.estimatedMonthlyUsd,
      approvedMonthlyUsd: approval.approvedMonthlyUsd,
      estimatedInitialUsd: approval.estimatedInitialUsd,
      approvedInitialUsd: approval.approvedInitialUsd,
      expenseOwner: inputs.data.expenseOwner,
      alarmThresholdsPercent: approval.alertEmails.length ? [80, 100] : []
    },
    deploymentOperator: approval?.deploymentOperator ?? null,
    cleanupOwner: approval?.cleanupOwner ?? null,
    deploymentIntervalUtcDates: approval && { from: approval.startsOn, through: approval.endsOn },
    outstandingAcceptanceGates: Object.entries(gates).map(([id, requiredBy]) => ({
      id, requiredBy, evidence: "unavailable"
    }))
  } as const;
}

function main() {
  const [configPath, templatePath, migrationUsername, expenseOwner, outputPath, ...extra] = process.argv.slice(2);
  if (!configPath || !templatePath || !migrationUsername || !expenseOwner || !outputPath || extra.length) {
    throw new Error("Use CONFIG LOCKED_TEMPLATE MIGRATION_USERNAME EXPENSE_OWNER UNUSED_OUTPUT");
  }
  const read = (path: string): unknown => JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/u, ""));
  const manifest = buildReadinessManifest(read(configPath), read(templatePath), currentCandidate(),
    { migrationUsername, expenseOwner }, new Date());
  writeFileSync(outputPath, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); }
  catch (error) {
    const message = error instanceof SyntaxError ? "Invalid readiness input JSON" :
      error instanceof Error && !("code" in error) ? error.message : "Could not read inputs or create unused output";
    console.error(message);
    process.exitCode = 1;
  }
}
