import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  ArnFormat, Duration, RemovalPolicy, Stack, aws_iam as iam, aws_scheduler as scheduler, aws_sqs as sqs
} from "aws-cdk-lib";
import { CfnInclude } from "aws-cdk-lib/cloudformation-include";
import { Construct } from "constructs";
import { pilotName, type PilotConfig } from "./config";

export class PilotQueues extends Construct {
  readonly source: sqs.CfnQueue;
  readonly dead: sqs.CfnQueue;
  readonly publisher: iam.IManagedPolicy;
  readonly consumer: iam.IManagedPolicy;
  readonly operator: iam.IManagedPolicy;
  readonly schedules: scheduler.CfnScheduleGroup;
  readonly wakeup: sqs.Queue;
  readonly schedulerRole: iam.Role;
  readonly reconciliation: iam.ManagedPolicy;

  constructor(scope: Construct, config: PilotConfig) {
    super(scope, "Messaging");
    const name = pilotName(config);
    const standard = new CfnInclude(this, "AcceptedM65", {
      templateFile: fileURLToPath(new URL("../../queue/standard-queues.json", import.meta.url)),
      parameters: { QueueName: name + "-execution" }
    });
    this.source = standard.getResource("ExecutionQueue") as sqs.CfnQueue;
    this.dead = standard.getResource("ExecutionDLQ") as sqs.CfnQueue;
    for (const resource of [this.source, this.dead, standard.getResource("TransportSecurity")]) {
      resource.applyRemovalPolicy(RemovalPolicy.RETAIN);
    }
    const policy = (id: string) => iam.ManagedPolicy.fromManagedPolicyArn(this, id + "Ref", standard.getResource(id).ref);
    this.publisher = policy("PublisherPolicy");
    this.consumer = policy("WorkerPolicy");
    this.operator = policy("OperatorPolicy");

    this.schedules = new scheduler.CfnScheduleGroup(this, "Schedules", { name: name + "-schedules" });
    const dead = new sqs.Queue(this, "WakeupDead", {
      queueName: name + "-wakeup-dead", enforceSSL: true, encryption: sqs.QueueEncryption.SQS_MANAGED,
      retentionPeriod: Duration.days(14), removalPolicy: RemovalPolicy.RETAIN,
      redriveAllowPolicy: {
        redrivePermission: sqs.RedrivePermission.BY_QUEUE,
        sourceQueues: [sqs.Queue.fromQueueArn(this, "WakeupSourceRef", Stack.of(this).formatArn({
          service: "sqs", resource: name + "-wakeup"
        }))]
      }
    });
    this.wakeup = new sqs.Queue(this, "Wakeup", {
      queueName: name + "-wakeup", enforceSSL: true, encryption: sqs.QueueEncryption.SQS_MANAGED,
      retentionPeriod: Duration.days(4), removalPolicy: RemovalPolicy.RETAIN,
      deadLetterQueue: { queue: dead, maxReceiveCount: 8 }
    });
    for (const queue of [dead, this.wakeup]) {
      const policy = queue.node.findChild("Policy");
      if (!(policy instanceof sqs.QueuePolicy)) throw new Error("Missing TLS queue policy");
      policy.applyRemovalPolicy(RemovalPolicy.RETAIN);
    }
    this.schedulerRole = new iam.Role(this, "SchedulerDelivery", {
      assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com", {
        conditions: { StringEquals: { "aws:SourceAccount": config.account }, ArnEquals: { "aws:SourceArn": this.schedules.attrArn } }
      })
    });
    this.schedulerRole.addToPolicy(new iam.PolicyStatement({
      actions: ["sqs:SendMessage"], resources: [this.wakeup.queueArn, dead.queueArn]
    }));
    // The adapter builds names from the SHA-256 of the JSON-encoded deployment ID.
    const prefix = "ac-" + createHash("sha256").update(JSON.stringify(config.deployment)).digest("hex").slice(0, 16) + "-";
    const scheduleArn = Stack.of(this).formatArn({
      service: "scheduler", resource: "schedule", resourceName: `${this.schedules.ref}/${prefix}*`,
      arnFormat: ArnFormat.SLASH_RESOURCE_NAME
    });
    this.reconciliation = new iam.ManagedPolicy(this, "ScheduleReconciliation", {
      statements: [
        new iam.PolicyStatement({
          actions: ["scheduler:CreateSchedule", "scheduler:UpdateSchedule", "scheduler:DeleteSchedule", "scheduler:GetSchedule"],
          resources: [scheduleArn]
        }),
        new iam.PolicyStatement({ actions: ["scheduler:ListSchedules"], resources: ["*"] }),
        new iam.PolicyStatement({
          actions: ["iam:PassRole"], resources: [this.schedulerRole.roleArn],
          conditions: { StringEquals: { "iam:PassedToService": "scheduler.amazonaws.com" } }
        })
      ]
    });
  }
}
