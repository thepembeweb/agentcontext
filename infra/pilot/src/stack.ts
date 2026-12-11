import {
  BootstraplessSynthesizer, CfnOutput, CfnParameter, CfnRule, Fn, Stack, Tags, Duration, type IStackSynthesizer, type StackProps,
  aws_budgets as budgets, aws_ecs as ecs, aws_elasticloadbalancingv2 as elb, aws_route53 as dns
} from "aws-cdk-lib";
import type { Construct } from "constructs";
import { proposalIdentity } from "./approval";
import { type PilotConfig, pilotName, roles, shortName } from "./config";
import { PilotNetwork } from "./network";
import { PilotQueues } from "./messaging";
import { PilotArtifacts } from "./storage";
import { PilotWorkload } from "./workloads";

export class PilotStack extends Stack {
  private readonly zones: readonly string[];

  override get availabilityZones(): string[] { return [...this.zones]; }

  constructor(scope: Construct, id: string, props: StackProps & { config: PilotConfig }) {
    super(scope, id, { ...props, synthesizer: new BootstraplessSynthesizer() as IStackSynthesizer });
    const { config } = props;
    this.zones = config.network.zones;
    const name = pilotName(config);
    for (const [tag, value] of Object.entries({
      Application: "agentcontext", Environment: config.environment, Deployment: config.deployment, ...config.tags
    })) Tags.of(this).add(tag, value);
    const approval = config.approval;
    const gate = new CfnParameter(this, "DeploymentApproval", {
      type: "String", default: "review-only",
      allowedValues: ["review-only"],
      description: "Requires recorded owner approval. The offline review template can never deploy."
    });
    new CfnRule(this, "RequireOwnerApproval").addAssertion(
      Fn.conditionEquals(gate.valueAsString, "owner-approved"),
      "Review assemblies are blocked. Deployment requires recorded owner approval."
    );

    const network = new PilotNetwork(this, config);
    const queues = new PilotQueues(this, config);
    this.templateOptions.description = "AgentContext internal pilot workload isolation";
    const artifacts = new PilotArtifacts(this, config, network);
    const cluster = new ecs.Cluster(this, "Cluster", { vpc: network.vpc, clusterName: name });
    const services = Object.fromEntries(roles.map(role =>
      [role, new PilotWorkload(this, role, config, network, cluster as ecs.ICluster, queues, artifacts)]));
    const api = services.api;
    if (!api) throw new Error("Missing API service");
    const alb = new elb.ApplicationLoadBalancer(this, "Ingress", {
      vpc: network.vpc, vpcSubnets: { subnets: network.vpc.isolatedSubnets },
      loadBalancerName: shortName(config), internetFacing: false,
      securityGroup: network.ingress, dropInvalidHeaderFields: true,
      idleTimeout: Duration.seconds(60)
    });
    const listener = alb.addListener("Https", {
      port: 443, open: false, protocol: elb.ApplicationProtocol.HTTPS,
      certificates: [elb.ListenerCertificate.fromArn(config.network.certificateArn)],
      sslPolicy: elb.SslPolicy.RECOMMENDED_TLS
    });
    listener.addTargets("Api", {
      port: 8080, protocol: elb.ApplicationProtocol.HTTP, targets: [api.service],
      deregistrationDelay: Duration.seconds(30),
      healthCheck: { path: "/readyz", healthyHttpCodes: "200", interval: Duration.seconds(30), timeout: Duration.seconds(5) }
    });
    new dns.CfnRecordSet(this, "PrivateApiDns", {
      hostedZoneId: config.network.privateHostedZoneId, name: config.network.apiHost, type: "A",
      aliasTarget: { dnsName: alb.loadBalancerDnsName, hostedZoneId: alb.loadBalancerCanonicalHostedZoneId }
    });

    if (approval.mode === "approved" && approval.alertEmails.length) {
      new budgets.CfnBudget(this, "Budget", {
        budget: {
          budgetName: name, timeUnit: "MONTHLY", budgetType: "COST",
          budgetLimit: { amount: approval.approvedMonthlyUsd, unit: "USD" },
          costFilters: { TagKeyValue: [`user:Deployment$${config.deployment}`] }
        },
        notificationsWithSubscribers: [80, 100].map(threshold => ({
          notification: { comparisonOperator: "GREATER_THAN", notificationType: "ACTUAL", threshold, thresholdType: "PERCENTAGE" },
          subscribers: approval.alertEmails.map(address => ({ address, subscriptionType: "EMAIL" }))
        }))
      });
    }

    const outputs = {
      ApiUrl: `https://${config.network.apiHost}`, VpcId: network.vpc.vpcId,
      PeeringId: network.peering.ref,
      ClusterName: cluster.clusterName, ArtifactBucket: artifacts.bucket.bucketName,
      ArtifactReaderPolicyArn: artifacts.read.managedPolicyArn, ArtifactCleanupPolicyArn: artifacts.cleanup.managedPolicyArn,
      ScheduleGroup: queues.schedules.ref, ScheduleTargetArn: queues.wakeup.queueArn,
      ScheduleDeliveryRoleArn: queues.schedulerRole.roleArn, ScheduleReconciliationPolicyArn: queues.reconciliation.managedPolicyArn,
      SelectedSecretProvider: config.provider.kind
    };
    for (const [id, value] of Object.entries(outputs)) new CfnOutput(this, id, { value });
  }
}

export function createPilotStack(scope: Construct, config: PilotConfig, candidate?: string): PilotStack {
  const stack = new PilotStack(scope, "Pilot", {
    config, stackName: pilotName(config), env: { account: config.account, region: config.region }, terminationProtection: true
  });
  if (config.approval.mode === "approved") {
    if (!candidate) throw new Error("Expected a candidate for the locked pilot proposal");
    stack.templateOptions.metadata = { ...stack.templateOptions.metadata, PilotProposal: proposalIdentity(config, candidate) };
  }
  return stack;
}
