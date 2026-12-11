import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { parsePilotConfig, pilotName } from "../src/config";
import { PilotStack } from "../src/stack";

const raw = JSON.parse(readFileSync(new URL("../review.json", import.meta.url), "utf8"));
function synth(input = raw) {
  const config = parsePilotConfig(input, new Date("2026-12-10T00:00:00Z"));
  const app = new App({ analyticsReporting: false });
  const stack = new PilotStack(app, "Pilot", {
    config, stackName: pilotName(config), env: { account: config.account, region: config.region }, terminationProtection: true
  });
  return Template.fromStack(stack);
}

test("offline review synthesizes task limits and private ingress without a default route", () => {
  const template = synth();
  template.resourceCountIs("AWS::EC2::Subnet", 2);
  template.resourceCountIs("AWS::EC2::VPCEndpoint", 6);
  for (const kind of ["AWS::EC2::NatGateway", "AWS::EC2::InternetGateway", "AWS::Lambda::Function",
    "AWS::DocDB::DBCluster", "AWS::ApplicationAutoScaling::ScalableTarget"]) template.resourceCountIs(kind, 0);
  template.hasResourceProperties("AWS::ElasticLoadBalancingV2::LoadBalancer", { Scheme: "internal" });
  template.hasResourceProperties("AWS::ElasticLoadBalancingV2::Listener", { Protocol: "HTTPS", Port: 443 });
  template.hasResourceProperties("AWS::ElasticLoadBalancingV2::TargetGroup", { HealthCheckPath: "/readyz" });
  template.resourceCountIs("AWS::ECS::Service", 4);
  for (const [role, settings] of Object.entries(raw.workloads)) {
    const size = settings as typeof raw.workloads.api;
    template.hasResourceProperties("AWS::ECS::Service", {
      ServiceName: `ac-internal-review-example-${role}`, DesiredCount: size.desired,
      DeploymentConfiguration: Match.objectLike({ MaximumPercent: 100, MinimumHealthyPercent: 0,
        DeploymentCircuitBreaker: { Enable: true, Rollback: true } }),
      EnableExecuteCommand: false, NetworkConfiguration: { AwsvpcConfiguration: {
        AssignPublicIp: "DISABLED", SecurityGroups: Match.anyValue(), Subnets: Match.anyValue()
      } }
    });
    template.hasResourceProperties("AWS::ECS::TaskDefinition", {
      Family: `ac-internal-review-example-${role}`, Cpu: String(size.cpu), Memory: String(size.memoryMiB),
      ContainerDefinitions: [Match.objectLike({
        Image: Match.anyValue(), User: "1000:1000", StopTimeout: 60, HealthCheck: Match.anyValue(),
        ReadonlyRootFilesystem: true, Privileged: Match.absent(), MountPoints: Match.absent(),
        LinuxParameters: { Capabilities: { Drop: ["ALL"] }, InitProcessEnabled: true },
        Secrets: [{ Name: "MONGODB_URI", ValueFrom: Match.stringLikeRegexp("arn:aws:secretsmanager:.*::[0-9]{32}$") }]
      })]
    });
  }
  const json = template.toJSON();
  const tasks = JSON.stringify(template.findResources("AWS::ECS::TaskDefinition"));
  for (const [role, settings] of Object.entries(raw.workloads)) {
    const image = (settings as typeof raw.workloads.api).image as string;
    assert.ok(tasks.includes(`pilot/${role}`));
    assert.ok(tasks.includes(image.split("@")[1] ?? ""));
  }
  for (const route of Object.values(template.findResources("AWS::EC2::Route"))) {
    assert.ok([raw.network.mongoCidr, raw.network.ingressCidr].includes(route.Properties.DestinationCidrBlock));
    assert.ok(route.Properties.VpcPeeringConnectionId);
  }
  assert.deepEqual(json.Parameters.DeploymentApproval.AllowedValues, ["review-only"]);
  assert.match(JSON.stringify(json.Rules), /owner-approved/u);
  assert.doesNotMatch(JSON.stringify(json), /mongodb(?:\+srv)?:\/\/|SecretString|SecretBinary|CREDENTIAL_RECEIPT_KEY|OPENAI_API_KEY|AdministratorAccess/u);
  template.hasResourceProperties("AWS::EC2::VPC", { Tags: Match.arrayWith([
    { Key: "CostCenter", Value: "offline-review" }, { Key: "Deployment", Value: "review-example" },
    { Key: "Environment", Value: "internal" }, { Key: "Owner", Value: "pilot-review" }
  ]) });
});

test("M6.5 queues retain their canonical transport and least-privilege policies", () => {
  const template = synth();
  const { Resources: resources } = template.toJSON();
  const queue = resources.ExecutionQueue;
  const dead = resources.ExecutionDLQ;
  assert.equal(queue.DeletionPolicy, "Retain");
  assert.equal(dead.UpdateReplacePolicy, "Retain");
  assert.equal(queue.Properties.QueueName, "ac-internal-review-example-execution");
  assert.equal(queue.Properties.SqsManagedSseEnabled, true);
  assert.equal(dead.Properties.SqsManagedSseEnabled, true);
  assert.equal(queue.Properties.MessageRetentionPeriod, 345600);
  assert.equal(dead.Properties.MessageRetentionPeriod, 1209600);
  assert.equal(queue.Properties.VisibilityTimeout, 30);
  assert.equal(queue.Properties.ReceiveMessageWaitTimeSeconds, 10);
  assert.deepEqual(queue.Properties.RedrivePolicy, { deadLetterTargetArn: { "Fn::GetAtt": ["ExecutionDLQ", "Arn"] }, maxReceiveCount: 8 });
  assert.equal(dead.Properties.RedriveAllowPolicy.redrivePermission, "byQueue");
  assert.match(JSON.stringify(dead.Properties.RedriveAllowPolicy.sourceQueueArns), /ac-internal-review-example-execution/u);
  assert.deepEqual(resources.TransportSecurity.Properties.PolicyDocument.Statement[0].Condition,
    { Bool: { "aws:SecureTransport": "false" } });
  assert.equal(resources.TransportSecurity.DeletionPolicy, "Retain");
  assert.deepEqual(resources.PublisherPolicy.Properties.PolicyDocument.Statement[1].Action, ["sqs:SendMessage"]);
  assert.deepEqual(resources.WorkerPolicy.Properties.PolicyDocument.Statement[1].Action,
    ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility"]);
  assert.deepEqual(resources.OperatorPolicy.Properties.PolicyDocument.Statement[1].Resource,
    { "Fn::GetAtt": ["ExecutionDLQ", "Arn"] });
  const attached = JSON.stringify(template.findResources("AWS::IAM::Role"));
  assert.match(attached, /"Ref":"PublisherPolicy"/u);
  assert.match(attached, /"Ref":"WorkerPolicy"/u);
  assert.doesNotMatch(attached, /"Ref":"OperatorPolicy"/u);
  template.resourceCountIs("AWS::Scheduler::ScheduleGroup", 1);
  template.resourceCountIs("AWS::Scheduler::Schedule", 0);
  template.hasOutput("ScheduleGroup", {});
  template.hasOutput("ExecutionQueueUrl", {});
  template.hasOutput("DeadLetterQueueUrl", {});
});

test("artifact objects are private and retained; IAM permits only the adapter key scope", () => {
  const template = synth();
  template.hasResource("AWS::S3::Bucket", {
    DeletionPolicy: "Retain", UpdateReplacePolicy: "Retain",
    Properties: Match.objectLike({
      VersioningConfiguration: { Status: "Enabled" },
      BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }] },
      OwnershipControls: { Rules: [{ ObjectOwnership: "BucketOwnerEnforced" }] },
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true },
      LifecycleConfiguration: { Rules: [{ AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 }, Status: "Enabled" }] }
    })
  });
  const buckets = Object.keys(template.findResources("AWS::S3::Bucket"));
  const bucketArn = { "Fn::GetAtt": [buckets[0], "Arn"] };
  const keyScope = { "Fn::Join": ["", [bucketArn, `/${raw.deployment}/artifacts/${raw.artifactScopeHash}/*`]] };
  const expected = (Action: string | string[], Resource: object) => ({ Action, Resource, Effect: "Allow" });
  const metadata = expected(["s3:GetBucketPublicAccessBlock", "s3:GetBucketVersioning"], bucketArn);
  const get = expected("s3:GetObject", keyScope);
  const put = expected("s3:PutObject", keyScope);
  const removeVersion = expected("s3:DeleteObjectVersion", keyScope);
  const list = expected("s3:ListBucket", bucketArn);
  const managed = template.findResources("AWS::IAM::ManagedPolicy");
  for (const [role, statements] of Object.entries({
    Publish: [metadata, get, put],
    Read: [metadata, get],
    Cleanup: [metadata, get, removeVersion, list]
  })) {
    const policy = Object.entries(managed).find(([id]) => id.startsWith("Artifacts" + role))?.[1];
    assert.deepEqual(policy?.Properties.PolicyDocument.Statement, statements);
  }
  const gateway = Object.values(template.findResources("AWS::EC2::VPCEndpoint"))
    .find(endpoint => endpoint.Properties.VpcEndpointType === "Gateway");
  assert.ok(gateway);
  const executionDefinition = Object.values(template.findResources("AWS::ECS::TaskDefinition"))
    .find(task => task.Properties.Family.endsWith("-execution"));
  const viaGateway = (statement: object) => ({ ...statement, Principal: { AWS: "*" },
    Condition: { ArnEquals: { "aws:PrincipalArn": executionDefinition?.Properties.TaskRoleArn } } });
  const ecr = expected("s3:GetObject", { "Fn::Join": ["", [
    "arn:", { Ref: "AWS::Partition" }, `:s3:::prod-${raw.region}-starport-layer-bucket/*`
  ]] });
  assert.deepEqual(gateway.Properties.PolicyDocument.Statement,
    [{ ...ecr, Principal: { AWS: "*" } }, ...[metadata, get, put].map(viaGateway)]);
  const artifactPolicy = Object.values(template.findResources("AWS::S3::BucketPolicy"))[0];
  assert.equal(artifactPolicy?.DeletionPolicy, "Retain");
  assert.match(JSON.stringify(artifactPolicy), /aws:SecureTransport/u);
});

test("MongoDB and Secrets Manager variants have separate grants and a gated budget", () => {
  const mongo = synth();
  mongo.hasOutput("SelectedSecretProvider", { Value: "mongodb" });
  const mongoPolicies = JSON.stringify(mongo.findResources("AWS::IAM::Policy"));
  assert.match(mongoPolicies, /bootstrap\/vault-kek-v1/u);
  const statements = Object.values(mongo.findResources("AWS::IAM::Policy"))
    .flatMap(resource => resource.Properties.PolicyDocument.Statement);
  for (const statement of statements) {
    if (statement.Effect === "Allow") assert.ok(!statement.Action.includes("kms:Decrypt"));
  }

  const tenantHex = Buffer.from(raw.mongo.organisationId).toString("hex");
  const provider = { kind: "aws-secrets-manager", namespace: "internal", tenantHex,
    kmsKeyArn: `arn:aws:kms:${raw.region}:${raw.account}:key/00000000-0000-4000-8000-000000000000` };
  const approval = { mode: "approved", reference: "change-004", approvedBy: "Owner", cleanupOwner: "Operator",
    deploymentRoleArn: `arn:aws:iam::${raw.account}:role/ApprovedDeploy`, deploymentOperator: "PilotOperator",
    startsOn: "2026-12-10", endsOn: "2027-01-10",
    estimatedMonthlyUsd: 75, approvedMonthlyUsd: 100, estimatedInitialUsd: 0, approvedInitialUsd: 10,
    alertEmails: ["owner@example.invalid"] };
  const aws = synth({ ...raw, provider, approval });
  aws.hasOutput("SelectedSecretProvider", { Value: "aws-secrets-manager" });
  assert.deepEqual(aws.toJSON().Parameters.DeploymentApproval.AllowedValues, ["review-only"]);
  for (const variant of [mongo, aws]) variant.resourceCountIs("AWS::SecretsManager::Secret", 0);
  aws.hasResourceProperties("AWS::Budgets::Budget", {
    Budget: Match.objectLike({ BudgetLimit: { Amount: 100, Unit: "USD" }, TimeUnit: "MONTHLY" })
  });
  const policies = JSON.stringify(aws.findResources("AWS::IAM::Policy"));
  assert.ok(policies.includes(`agentcontext/internal/${tenantHex}/*`));
  assert.match(policies, /"Null":\{"secretsmanager:VersionId":"false"\}/u);
  assert.match(policies, /kms:EncryptionContext:SecretARN/u);
  assert.doesNotMatch(policies, /bootstrap\/vault-/u);
  const roles = JSON.stringify(aws.findResources("AWS::IAM::Role"));
  assert.doesNotMatch(roles, /AdministratorAccess|AmazonECSTaskExecutionRolePolicy/u);
});

test("the task paths, effective policy attachments and endpoint principals match their workload", () => {
  const template = synth();
  const resources = template.toJSON().Resources;
  const byType = (type: string) => Object.values(template.findResources(type)).map(resource => resource.Properties);
  const tasks = byType("AWS::ECS::TaskDefinition");
  const roleIds = new Set<string>();
  const endpoints = byType("AWS::EC2::VPCEndpoint");
  const viaSecrets = endpoints.find(endpoint => JSON.stringify(endpoint.ServiceName).includes("secretsmanager"));
  const viaQueue = endpoints.find(endpoint => JSON.stringify(endpoint.ServiceName).includes("sqs"));
  assert.ok(viaSecrets && viaQueue);
  const statementsFor = (roleId: string) => byType("AWS::IAM::Policy")
    .filter(policy => policy.Roles.some((ref: { Ref: string }) => ref.Ref === roleId))
    .flatMap(policy => policy.PolicyDocument.Statement);
  for (const { orgRole, task } of tasks.map(task => ({ orgRole: task.ContainerDefinitions[0].Name, task }))) {
    assert.equal(task.NetworkMode, "awsvpc");
    assert.equal(task.PidMode, undefined);
    assert.equal(task.IpcMode, undefined);
    assert.equal(task.Volumes, undefined);
    const taskIdentity = task.TaskRoleArn["Fn::GetAtt"][0] as string;
    const executionIdentity = task.ExecutionRoleArn["Fn::GetAtt"][0] as string;
    for (const roleId of [taskIdentity, executionIdentity]) {
      assert.ok(!roleIds.has(roleId));
      roleIds.add(roleId);
      assert.deepEqual(resources[roleId].Properties.AssumeRolePolicyDocument.Statement, [{
        Action: "sts:AssumeRole", Effect: "Allow",
        Principal: { Service: "ecs-tasks.amazonaws.com" },
        Condition: {
          StringEquals: { "aws:SourceAccount": raw.account },
          ArnLike: { "aws:SourceArn": { "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, `:ecs:${raw.region}:${raw.account}:*`]] } }
        }
      }]);
    }
    const expected = raw.mongo.identities[orgRole as keyof typeof raw.mongo.identities];
    assert.deepEqual(task.ContainerDefinitions[0].Environment.filter((item: { Name: string }) =>
      item.Name === "MONGODB_EXPECTED_USERNAME"), [{ Name: "MONGODB_EXPECTED_USERNAME", Value: expected.username }]);
    const executionStatements = statementsFor(executionIdentity);
    const secretAllows = executionStatements.filter(statement => statement.Action.includes("secretsmanager:"));
    assert.deepEqual(secretAllows, [{ Action: "secretsmanager:GetSecretValue", Effect: "Allow", Resource: expected.arn,
      Condition: { StringEquals: { "secretsmanager:VersionId": expected.version } } }]);
    assert.ok(viaSecrets.PolicyDocument.Statement.some((statement: { Condition: { ArnEquals: Record<string, unknown> } }) =>
      JSON.stringify(statement.Condition.ArnEquals["aws:PrincipalArn"]) === JSON.stringify(task.ExecutionRoleArn)));
    const taskStatements = statementsFor(taskIdentity);
    assert.ok(taskStatements.some(statement => statement.Effect === "Deny" && statement.Action.includes("sts:AssumeRole*")));
    if (orgRole !== "credential") {
      assert.ok(taskStatements.some(statement => statement.Effect === "Deny" &&
        statement.Action.includes("secretsmanager:*") && statement.Action.includes("kms:Decrypt")));
      assert.doesNotMatch(JSON.stringify(viaSecrets.PolicyDocument), new RegExp(taskIdentity, "u"));
    }
    assert.equal(JSON.stringify(viaQueue.PolicyDocument).includes(taskIdentity), ["publisher", "execution"].includes(orgRole));
    for (const name of ["OperatorPolicy", "ScheduleReconciliation", "ArtifactsCleanup", "ArtifactsRead"]) {
      assert.ok(!JSON.stringify(resources[taskIdentity].Properties.ManagedPolicyArns ?? []).includes(name));
    }
  }
  assert.equal(roleIds.size, 8);
  for (const endpoint of endpoints) {
    assert.ok(endpoint.PolicyDocument.Statement.length > 0);
    assert.ok(endpoint.PolicyDocument.Statement.every((statement: { Action: unknown }) => statement.Action !== "*"));
  }
});
