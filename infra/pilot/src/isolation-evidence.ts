import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { currentCandidate, proposalIdentity } from "./approval";
import { bootstrapReferences, parsePilotConfig, roles, type PilotConfig } from "./config";

type Read = (service: string, command: string, ...args: string[]) => unknown;
type Section = { status: "observed"; data: unknown } | { status: "unavailable" };

const taskFields = "{arn:taskDefinitionArn,cpu:cpu,memory:memory,network:networkMode,pid:pidMode,ipc:ipcMode,roles:[taskRoleArn,executionRoleArn],platform:runtimePlatform,storage:ephemeralStorage,volumes:volumes[].{name:name,host:host,efs:efsVolumeConfiguration.fileSystemId},containers:containerDefinitions[].{name:name,image:image,user:user,readonly:readonlyRootFilesystem,privileged:privileged,mounts:mountPoints,volumesFrom:volumesFrom,linux:linuxParameters,ports:portMappings,stopTimeout:stopTimeout,secretReferences:secrets[].{name:name,reference:valueFrom}}}";
const serviceFields = "services[].{arn:serviceArn,definition:taskDefinition,status:status,desired:desiredCount,running:runningCount,exec:enableExecuteCommand,network:networkConfiguration,serviceConnect:serviceConnectConfiguration.enabled,deployments:deployments[].{status:status,definition:taskDefinition,running:runningCount}}";
const tasksFields = "tasks[].{arn:taskArn,definition:taskDefinitionArn,platform:platformVersion,status:lastStatus,health:healthStatus,exec:enableExecuteCommand,containers:containers[].{name:name,digest:imageDigest,health:healthStatus,status:lastStatus},enis:attachments[].details[?name=='networkInterfaceId'].value}";

export function collectPilotEvidence(config: PilotConfig, candidate: string, observedAt: string, read: Read) {
  const identity = proposalIdentity(config, candidate);
  const { stackName } = identity;
  const caller = read("sts", "get-caller-identity", "--query", "Account");
  if (caller !== config.account) throw new Error("AWS account differs from the approved evidence target");

  const template = read("cloudformation", "get-template", "--stack-name", stackName, "--template-stage", "Original",
    "--query", "TemplateBody");
  const body = typeof template === "string" ? JSON.parse(template) as unknown : template;
  const proposal = (body as { Metadata?: { PilotProposal?: typeof identity } } | null)?.Metadata?.PilotProposal;
  if (proposal?.candidate !== identity.candidate || proposal.configSha256 !== identity.configSha256 || proposal.stackName !== stackName) {
    throw new Error("Deployed proposal differs from the requested candidate and configuration");
  }

  const sections: Record<string, Section> = {};
  const manual = { mongoPrivileges: "unavailable", effectiveRuntimeIdentity: "unavailable", connectivity: "unavailable",
    protectedChannel: "unavailable", credentialAndKeyIsolation: "unavailable", logRedaction: "unavailable",
    imageProvenanceAndScan: "unavailable" } as const;

  function observe(name: string, service: string, command: string, ...args: string[]) {
    try {
      const data = read(service, command, ...args);
      if (data === null || data === undefined) throw new Error("Missing evidence");
      sections[name] = { status: "observed", data };
      return data;
    } catch {
      sections[name] = { status: "unavailable" };
      return undefined;
    }
  }

  const cluster = observe("cluster", "ecs", "describe-clusters", "--clusters", stackName,
    "--query", "clusters[].{arn:clusterArn,status:status,running:runningTasksCount,services:activeServicesCount}");
  const serviceNames = roles.map(role => stackName + "-" + role);
  const services = observe("services", "ecs", "describe-services", "--cluster", stackName,
    "--services", ...serviceNames, "--query", serviceFields) as { definition: string }[] | undefined;
  const taskArns = observe("runningTaskIds", "ecs", "list-tasks", "--cluster", stackName, "--desired-status", "RUNNING",
    "--query", "taskArns") as string[] | undefined;

  const running: { definition: string; containers?: { digest?: string }[] }[] = [];
  if (Array.isArray(taskArns)) {
    for (let i = 0; i < taskArns.length; i += 100) {
      const tasks = observe("runningTasks/" + i, "ecs", "describe-tasks", "--cluster", stackName,
        "--tasks", ...taskArns.slice(i, i + 100), "--query", tasksFields) as typeof running | undefined;
      if (Array.isArray(tasks)) running.push(...tasks);
    }
  }
  const definitions = new Set([...(services ?? []), ...running].map(item => item.definition));
  const imageDigests = Object.fromEntries(roles.map(role => {
    const expected = config.workloads[role].image.split("@").at(-1);
    const observed = running.filter(task => task.definition.startsWith(
      `arn:aws:ecs:${config.region}:${config.account}:task-definition/${stackName}-${role}:`))
      .flatMap(task => task.containers ?? []).map(container => container.digest);
    return [role, { expected, observed, status: !observed.length ? "unavailable" :
      observed.every(digest => digest === expected) ? "matches" : "mismatch" }];
  }));
  const roleArns = new Set<string>();
  for (const definition of definitions) {
    const task = observe("definition/" + definition, "ecs", "describe-task-definition", "--task-definition", definition,
      "--query", "taskDefinition." + taskFields) as { roles: string[] } | undefined;
    for (const arn of task?.roles ?? []) {
      if (arn) roleArns.add(arn);
    }
  }
  roleArns.add(`arn:aws:iam::${config.account}:role/aws-service-role/ecs.amazonaws.com/AWSServiceRoleForECS`);
  const managed = new Set<string>();
  for (const arn of roleArns) {
    const name = arn.split("/").at(-1) ?? "";
    const prefix = "iam/" + name;
    const role = observe(prefix, "iam", "get-role", "--role-name", name,
      "--query", "Role.{arn:Arn,trust:AssumeRolePolicyDocument,boundary:PermissionsBoundary.PermissionsBoundaryArn}") as
      { boundary?: string } | undefined;
    if (role?.boundary) managed.add(role.boundary);
    const attached = observe(prefix + "/attached", "iam", "list-attached-role-policies", "--role-name", name,
      "--query", "AttachedPolicies[].PolicyArn") as string[] | undefined;
    for (const policy of attached ?? []) managed.add(policy);
    const inline = observe(prefix + "/inline", "iam", "list-role-policies", "--role-name", name,
      "--query", "PolicyNames") as string[] | undefined;
    for (const policy of inline ?? []) {
      observe(prefix + "/inline/" + policy, "iam", "get-role-policy",
        "--role-name", name, "--policy-name", policy, "--query", "PolicyDocument");
    }
  }
  for (const arn of managed) {
    const version = observe("policy/" + arn + "/default", "iam", "get-policy", "--policy-arn", arn,
      "--query", "Policy.DefaultVersionId");
    if (typeof version === "string") {
      observe("policy/" + arn, "iam", "get-policy-version", "--policy-arn", arn,
        "--version-id", version, "--query", "PolicyVersion.Document");
    }
  }

  for (const { arn, version } of bootstrapReferences(config)) {
    observe("secret/" + arn, "secretsmanager", "describe-secret", "--secret-id", arn,
      "--query", "{arn:ARN,kms:KmsKeyId,deleted:DeletedDate,tags:Tags[?Key=='Application' || Key=='Environment']}");
    observe("secret-version/" + arn, "secretsmanager", "list-secret-version-ids", "--secret-id", arn,
      "--include-deprecated", "--query", `Versions[?VersionId=='${version}'].{id:VersionId,stages:VersionStages}`);
    observe("secret-policy/" + arn, "secretsmanager", "get-resource-policy", "--secret-id", arn,
      "--query", "{arn:ARN,policy:ResourcePolicy}");
  }
  if (config.provider.kind === "aws-secrets-manager") {
    const { kmsKeyArn, namespace, tenantHex } = config.provider;
    observe("connectorNamespace", "secretsmanager", "list-secrets", "--filters",
      `Key=name,Values=agentcontext/${namespace}/${tenantHex}/`,
      "--query", "SecretList[].{arn:ARN,kms:KmsKeyId,versions:SecretVersionsToStages,tags:Tags[?Key=='Application' || Key=='Environment']}");
    if (kmsKeyArn) {
      observe("kmsKey", "kms", "describe-key", "--key-id", kmsKeyArn,
        "--query", "KeyMetadata.{arn:Arn,state:KeyState,manager:KeyManager,usage:KeyUsage}");
      observe("kmsPolicy", "kms", "get-key-policy", "--key-id", kmsKeyArn, "--policy-name", "default", "--query", "Policy");
      observe("kmsGrants", "kms", "list-grants", "--key-id", kmsKeyArn,
        "--query", "Grants[].{grantee:GranteePrincipal,operations:Operations,constraints:Constraints}");
    }
  }

  const vpcs = observe("stackVpc", "cloudformation", "list-stack-resources", "--stack-name", stackName,
    "--query", "StackResourceSummaries[?ResourceType=='AWS::EC2::VPC'].PhysicalResourceId") as string[] | undefined;
  const vpcId = vpcs?.length === 1 ? vpcs[0] : undefined;
  if (vpcId && /^vpc-[a-f0-9]+$/u.test(vpcId)) {
    observe("vpc", "ec2", "describe-vpcs", "--vpc-ids", vpcId,
      "--query", "Vpcs[].{id:VpcId,cidr:CidrBlock,ipv6:Ipv6CidrBlockAssociationSet}");
    for (const [section, command, result] of [
      ["securityGroups", "describe-security-groups", "SecurityGroups[].{id:GroupId,ingress:IpPermissions,egress:IpPermissions}"],
      ["routes", "describe-route-tables", "RouteTables[].{id:RouteTableId,routes:Routes,associations:Associations}"],
      ["subnets", "describe-subnets", "Subnets[].{id:SubnetId,public:MapPublicIpOnLaunch,ipv6:AssignIpv6AddressOnCreation}"],
      ["natGateways", "describe-nat-gateways", "NatGateways[].{id:NatGatewayId,state:State}"],
      ["endpoints", "describe-vpc-endpoints", "VpcEndpoints[].{id:VpcEndpointId,service:ServiceName,policy:PolicyDocument,groups:Groups,subnets:SubnetIds,tables:RouteTableIds,privateDns:PrivateDnsEnabled,state:State}"],
      ["networkAcls", "describe-network-acls", "NetworkAcls[].{id:NetworkAclId,entries:Entries,associations:Associations}"],
      ["interfaces", "describe-network-interfaces", "NetworkInterfaces[].{id:NetworkInterfaceId,groups:Groups,ipv6:Ipv6Addresses,public:Association.PublicIp}"]
    ]) {
      observe(section!, "ec2", command!, "--filters", "Name=vpc-id,Values=" + vpcId, "--query", result!);
    }
    observe("internetGateways", "ec2", "describe-internet-gateways", "--filters",
      "Name=attachment.vpc-id,Values=" + vpcId, "--query", "InternetGateways[].InternetGatewayId");
    for (const side of ["requester", "accepter"]) {
      observe("peering/" + side, "ec2", "describe-vpc-peering-connections", "--filters",
        `Name=${side}-vpc-info.vpc-id,Values=${vpcId}`,
        "--query", "VpcPeeringConnections[].{id:VpcPeeringConnectionId,requester:RequesterVpcInfo,accepter:AccepterVpcInfo,status:Status.Code}");
    }
    observe("flowLogConfiguration", "ec2", "describe-flow-logs", "--filter", "Name=resource-id,Values=" + vpcId,
      "--query", "FlowLogs[].{id:FlowLogId,traffic:TrafficType,status:FlowLogStatus,destinationType:LogDestinationType}");
  }

  return { kind: "agentcontext-pilot-isolation-evidence-v1", identity, account: config.account, region: config.region,
    deployment: config.deployment, observedAt, sections, manual, imageDigests,
    runningTaskCoverage: Array.isArray(cluster) && cluster.length === 1 && services?.length === roles.length &&
      roles.every(role => definitions.size > 0 && running.some(task => task.definition.startsWith(
        `arn:aws:ecs:${config.region}:${config.account}:task-definition/${stackName}-${role}:`))) ? "observed" : "unavailable",
    acceptance: "requires-independent-review" };
}

function main() {
  const [configPath, profile, outputPath, ...extra] = process.argv.slice(2);
  if (!configPath || !profile || !/^[\w.-]+$/u.test(profile) || !outputPath || extra.length) {
    throw new Error("Use CONFIG AWS_CLI_PROFILE UNUSED_OUTPUT_PATH");
  }
  const config = parsePilotConfig(JSON.parse(readFileSync(configPath, "utf8").replace(/^\uFEFF/u, "")));
  if (config.approval.mode !== "approved") throw new Error("Approved pilot configuration required");
  const candidate = currentCandidate();
  const read: Read = (service, operation, ...args) => {
    try {
      const result = execFileSync("aws", [service, operation, ...args, "--profile", profile, "--region", config.region,
        "--output", "json", "--no-cli-pager"], {
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30000,
        env: { ...process.env, AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: "true", AWS_CLI_AUTO_PROMPT: "off" }
      });
      return JSON.parse(result) as unknown;
    } catch {
      throw new Error(`Evidence unavailable for ${service} ${operation}`);
    }
  };
  const report = collectPilotEvidence(config, candidate, new Date().toISOString(), read);
  writeFileSync(outputPath, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); }
  catch (error) {
    console.error(error instanceof SyntaxError ? "Invalid evidence input JSON" : error instanceof Error ? error.message : "Evidence unavailable");
    process.exitCode = 1;
  }
}
