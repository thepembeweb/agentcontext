import { CfnParameter, aws_ec2 as ec2, Tags } from "aws-cdk-lib";
import { Construct } from "constructs";
import { type PilotConfig, type PilotRole, pilotName, roles } from "./config";

export class PilotNetwork extends Construct {
  readonly vpc: ec2.IVpc;
  readonly security: Record<PilotRole, ec2.SecurityGroup>;
  readonly ingress: ec2.SecurityGroup;
  readonly peering: ec2.CfnVPCPeeringConnection;
  readonly zones: [string, string];
  private readonly endpoints: ec2.SecurityGroup;
  private readonly s3: ec2.GatewayVpcEndpoint;
  readonly connectivity: ec2.CfnVPCEndpoint[] = [];

  constructor(scope: Construct, config: PilotConfig) {
    super(scope, "Network");
    const network = config.network;
    const zone = (id: string, value: string) => new CfnParameter(this, id, {
      type: "String", default: value, allowedValues: [value]
    }).valueAsString;
    this.zones = [zone("PrimaryZone", network.zones[0]), zone("IngressZone", network.zones[1])];
    const vpc = new ec2.Vpc(this, "Vpc", {
      ipAddresses: ec2.IpAddresses.cidr(network.vpcCidr),
      availabilityZones: this.zones,
      natGateways: 0, createInternetGateway: false,
      subnetConfiguration: [{ name: "pilot", subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 26 }],
      restrictDefaultSecurityGroup: false
    });
    // CDK's L2 class exposes optional interface properties as getters returning undefined.
    this.vpc = vpc as ec2.IVpc;
    this.peering = new ec2.CfnVPCPeeringConnection(this, "Peer", {
      vpcId: this.vpc.vpcId, peerVpcId: network.peerVpcId, peerOwnerId: network.peerAccount,
      ...(network.peerRoleArn && { peerRoleArn: network.peerRoleArn })
    });
    Tags.of(this.peering).add("Name", pilotName(config) + "-peer");
    this.vpc.isolatedSubnets.forEach((subnet, index) => {
      new ec2.CfnRoute(this, `PeerRoute${index + 1}`, {
        routeTableId: subnet.routeTable.routeTableId,
        destinationCidrBlock: network.peerCidr, vpcPeeringConnectionId: this.peering.ref
      });
    });

    const group = (id: string) => new ec2.SecurityGroup(this, id, { vpc: this.vpc, allowAllOutbound: false });
    this.ingress = group("Ingress");
    this.endpoints = group("ServiceEndpoints");
    this.security = { api: group("Api"), publisher: group("Publisher"), execution: group("Execution"), credential: group("Credential") };
    this.ingress.addIngressRule(ec2.Peer.ipv4(network.ingressCidr), ec2.Port.tcp(443), "Approved pilot clients");
    this.ingress.connections.allowTo(this.security.api, ec2.Port.tcp(8080), "Private API target");
    for (const role of roles) {
      const sg = this.security[role];
      sg.connections.allowTo(this.endpoints, ec2.Port.tcp(443), "Regional AWS interface endpoints");
      sg.addEgressRule(ec2.Peer.prefixList(network.s3PrefixList), ec2.Port.tcp(443), "Regional S3 gateway");
      sg.addEgressRule(ec2.Peer.ipv4(network.mongoCidr), ec2.Port.tcp(network.mongoPort), "Approved private MongoDB nodes");
    }

    const services = {
      EcrApi: ec2.InterfaceVpcEndpointAwsService.ECR,
      EcrDocker: ec2.InterfaceVpcEndpointAwsService.ECR_DOCKER,
      Logs: ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS,
      Sqs: ec2.InterfaceVpcEndpointAwsService.SQS,
      Bootstrap: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER
    };
    const subnet = this.vpc.isolatedSubnets[0];
    if (!subnet) throw new Error("Missing endpoint subnet");
    for (const [id, service] of Object.entries(services)) {
      const endpoint = vpc.addInterfaceEndpoint(id, {
        service, subnets: { subnets: [subnet] }, securityGroups: [this.endpoints], open: false,
        privateDnsEnabled: true
      });
      this.connectivity.push(endpoint.node.defaultChild as ec2.CfnVPCEndpoint);
    }
    this.s3 = vpc.addGatewayEndpoint("S3", { service: ec2.GatewayVpcEndpointAwsService.S3 });
    this.connectivity.push(this.s3.node.defaultChild as ec2.CfnVPCEndpoint);
  }

  permitS3(statement: import("aws-cdk-lib/aws-iam").PolicyStatement) {
    this.s3.addToPolicy(statement);
  }
}
