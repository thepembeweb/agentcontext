import {
  ArnFormat, Duration, Stack, RemovalPolicy, aws_ec2 as ec2, aws_ecr as ecr, aws_ecs as ecs, aws_iam as iam,
  aws_logs as logs
} from "aws-cdk-lib";
import { Construct } from "constructs";
import { type PilotConfig, type PilotRole, pilotName } from "./config";
import type { PilotNetwork } from "./network";
import type { PilotQueues } from "./messaging";
import type { PilotArtifacts } from "./storage";

function versionedSecretRead(ref: { arn: string; version: string }) {
  return new iam.PolicyStatement({
    actions: ["secretsmanager:GetSecretValue"], resources: [ref.arn],
    conditions: { StringEquals: { "secretsmanager:VersionId": ref.version } }
  });
}

const components = {
  api: "apps/api/src/pilot-api.ts",
  publisher: "apps/api/src/queue-process.ts",
  execution: "apps/api/src/queue-process.ts",
  credential: "apps/credential-worker/src/pilot-readiness.ts"
};

export class PilotWorkload extends Construct {
  readonly service: ecs.FargateService;
  readonly role: iam.Role;

  constructor(scope: Construct, role: PilotRole, config: PilotConfig, network: PilotNetwork,
    cluster: ecs.ICluster, queues: PilotQueues, artifacts: PilotArtifacts) {
    super(scope, role);
    const setting = config.workloads[role];
    const name = pilotName(config) + "-" + role;
    const stack = Stack.of(this);
    const assume = () => new iam.ServicePrincipal("ecs-tasks.amazonaws.com", { conditions: {
      StringEquals: { "aws:SourceAccount": config.account },
      ArnLike: { "aws:SourceArn": stack.formatArn({ service: "ecs", resource: "*" }) }
    } });
    const execution = new iam.Role(this, "ImageAndBootstrap", { assumedBy: assume() });
    const repositoryName = setting.image.slice(setting.image.indexOf("/") + 1, setting.image.indexOf("@"));
    const repository = ecr.Repository.fromRepositoryName(this, "ImageRepository", repositoryName);
    const digest = setting.image.slice(setting.image.indexOf("@") + 1);
    this.role = new iam.Role(this, "Task", { assumedBy: assume() });
    const logGroup = new logs.LogGroup(this, "Logs", {
      logGroupName: `/agentcontext/pilot/${name}`, retention: config.retention.logDays,
      removalPolicy: RemovalPolicy.RETAIN
    });
    const db = config.mongo.identities[role];
    const dbPermission = versionedSecretRead(db);
    const dbSecret: ecs.Secret = {
      arn: `${db.arn}::${db.version}`, hasField: false,
      grantRead(grantee) {
        return iam.Grant.addToPrincipal({
          grantee, actions: ["secretsmanager:GetSecretValue"], resourceArns: [db.arn],
          conditions: { StringEquals: { "secretsmanager:VersionId": db.version } }
        });
      }
    };
    network.permitInterface("Bootstrap", execution, dbPermission);
    const ecrToken = new iam.PolicyStatement({ actions: ["ecr:GetAuthorizationToken"], resources: ["*"] });
    const ecrPull = new iam.PolicyStatement({
      actions: ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"],
      resources: [repository.repositoryArn]
    });
    network.permitInterface("EcrApi", execution, ecrToken);
    network.permitInterface("EcrApi", execution, ecrPull);
    network.permitInterface("EcrDocker", execution, ecrPull);
    network.permitInterface("Logs", execution, new iam.PolicyStatement({
      actions: ["logs:CreateLogStream", "logs:PutLogEvents"], resources: [logGroup.logGroupArn]
    }));
    const definition = new ecs.FargateTaskDefinition(this, "Definition", {
      family: name, cpu: setting.cpu, memoryLimitMiB: setting.memoryMiB,
      taskRole: this.role, executionRole: execution,
      runtimePlatform: { operatingSystemFamily: ecs.OperatingSystemFamily.LINUX, cpuArchitecture: ecs.CpuArchitecture.X86_64 }
    });
    const env: Record<string, string> = {
      AGENTCONTEXT_PILOT: "true", TSX_DISABLE_CACHE: "1", MONGODB_ENVIRONMENT: "production",
      MONGODB_DATABASE: config.mongo.database, MONGODB_EXPECTED_USERNAME: db.username,
      MONGODB_CONNECT_MS: String(config.mongo.connectMs), MONGODB_SELECT_MS: String(config.mongo.selectMs),
      MONGODB_OPERATION_MS: String(config.mongo.operationMs), AWS_REGION: config.region
    };
    if (role === "api") {
      Object.assign(env, {
        AGENTCONTEXT_ORGANISATION_ID: config.mongo.organisationId, AGENTCONTEXT_API_ORIGIN: "https://" + config.network.apiHost,
        AGENTCONTEXT_ALB_PROXY_CIDR: config.network.vpcCidr
      });
    }
    const args = [];
    if (role === "publisher" || role === "execution") {
      Object.assign(env, {
        EXECUTION_QUEUE_URL: queues.source.ref, EXECUTION_DLQ_URL: queues.dead.ref,
        WORKER_CONCURRENCY: "1", WORKER_SHUTDOWN_MS: "45000"
      });
      this.role.addManagedPolicy(role === "publisher" ? queues.publisher : queues.consumer);
      network.permitInterface("Sqs", this.role, new iam.PolicyStatement({
        actions: ["sqs:GetQueueAttributes"], resources: [queues.source.attrArn, queues.dead.attrArn]
      }));
      network.permitInterface("Sqs", this.role, new iam.PolicyStatement({
        actions: role === "publisher" ? ["sqs:SendMessage"] :
          ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility"],
        resources: [queues.source.attrArn]
      }));
      if (role === "execution") {
        this.role.addManagedPolicy(artifacts.publish);
        artifacts.permitExecution(network, this.role);
        Object.assign(env, { M611B_BUCKET: artifacts.bucket.bucketName, M611B_DEPLOYMENT: config.deployment,
          M611B_ACCOUNT_ID: config.account, WORKER_COMPOSITION: "apps/api/src/pilot-execution.ts" });
      }
      args.push(role === "publisher" ? "publisher" : "worker");
    }
    this.role.addToPolicy(new iam.PolicyStatement({
      effect: iam.Effect.DENY, actions: ["sts:AssumeRole*", "iam:PassRole"], resources: ["*"]
    }));
    if (role === "credential") this.configureProvider(config, network, env);
    else this.role.addToPolicy(new iam.PolicyStatement({
      effect: iam.Effect.DENY,
      actions: ["secretsmanager:*", "kms:Decrypt", "kms:ReEncrypt*", "kms:GenerateDataKey*", "kms:CreateGrant"],
      resources: ["*"]
    }));

    const container = definition.addContainer("Workload", {
      containerName: role, image: ecs.ContainerImage.fromEcrRepository(repository, digest),
      user: "1000:1000", readonlyRootFilesystem: true,
      linuxParameters: new ecs.LinuxParameters(this, "Linux", { initProcessEnabled: true }),
      entryPoint: ["node", "--import", "tsx/esm", components[role]], command: args,
      environment: env, secrets: { MONGODB_URI: dbSecret },
      stopTimeout: Duration.seconds(60),
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: role }),
      healthCheck: {
        command: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8080/readyz',{signal:AbortSignal.timeout(3500)}).then(r=>{process.exitCode=r.ok?0:1},()=>{process.exitCode=1})"],
        interval: Duration.seconds(30), timeout: Duration.seconds(5), retries: 3, startPeriod: Duration.seconds(60)
      }
    });
    container.linuxParameters?.dropCapabilities(ecs.Capability.ALL);
    if (role === "api") container.addPortMappings({ containerPort: 8080 });
    this.service = new ecs.FargateService(this, "Service", {
      serviceName: name, cluster, taskDefinition: definition, desiredCount: setting.desired,
      minHealthyPercent: 0, maxHealthyPercent: 100, circuitBreaker: { enable: true, rollback: true },
      platformVersion: ecs.FargatePlatformVersion.VERSION1_4, enableExecuteCommand: false,
      assignPublicIp: false, vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED, availabilityZones: [network.zones[0]] },
      securityGroups: [network.security[role]], propagateTags: ecs.PropagatedTagSource.SERVICE,
      enableECSManagedTags: true
    });
    this.service.node.addDependency(...network.connectivity);
  }

  private configureProvider(config: PilotConfig, network: PilotNetwork, env: Record<string, string>) {
    const { provider, region, account, deployment } = config;
    const stack = Stack.of(this);
    Object.assign(env, { SECRET_MANAGEMENT_PROVIDER: provider.kind, CREDENTIAL_PROVIDER_MODE: "live", SECRET_DEPLOYMENT_ID: deployment });
    if (provider.kind === "mongodb") {
      Object.assign(env, {
        PILOT_VAULT_KEYS: JSON.stringify(provider.keys), PILOT_RECEIPT_KEY: JSON.stringify(provider.receiptKey),
        SECRET_ACTIVE_KEY_ID: provider.activeKeyId
      });
      for (const key of [...provider.keys, provider.receiptKey]) {
        const permission = versionedSecretRead(key);
        this.role.addToPolicy(permission);
        network.permitInterface("Bootstrap", this.role, permission);
      }
      return;
    }
    Object.assign(env, {
      CREDENTIAL_REGION: region, CREDENTIAL_AWS_ACCOUNT: account, CREDENTIAL_NAMESPACE: provider.namespace,
      ...(provider.kmsKeyArn && { CREDENTIAL_KMS_KEY: provider.kmsKeyArn })
    });
    const namespace = stack.formatArn({
      service: "secretsmanager", resource: "secret",
      resourceName: `agentcontext/${provider.namespace}/${provider.tenantHex}/*`,
      arnFormat: ArnFormat.COLON_RESOURCE_NAME
    });
    const connectorRead = new iam.PolicyStatement({
      actions: ["secretsmanager:GetSecretValue"], resources: [namespace],
      conditions: {
        StringEquals: {
          "secretsmanager:ResourceTag/Application": "agentcontext",
          "secretsmanager:ResourceTag/Environment": provider.namespace
        },
        Null: { "secretsmanager:VersionId": "false" }
      }
    });
    this.role.addToPolicy(connectorRead);
    network.permitInterface("Bootstrap", this.role, connectorRead);
    if (provider.kmsKeyArn) this.role.addToPolicy(new iam.PolicyStatement({
      actions: ["kms:Decrypt"], resources: [provider.kmsKeyArn],
      conditions: {
        StringEquals: { "kms:ViaService": `secretsmanager.${region}.${stack.urlSuffix}` },
        StringLike: { "kms:EncryptionContext:SecretARN": namespace }
      }
    }));
  }
}
