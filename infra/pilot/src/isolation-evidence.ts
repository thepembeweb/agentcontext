import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { currentCandidate, proposalIdentity } from "./approval";
import { bootstrapReferences, parsePilotConfig, roles, type PilotConfig, type PilotRole } from "./config";

type Read = (service: string, command: string, ...args: string[]) => unknown;
type Section = { status: "observed"; data: unknown } | { status: "unavailable" };

const taskFields = "{arn:taskDefinitionArn,cpu:cpu,memory:memory,network:networkMode,pid:pidMode,ipc:ipcMode,roles:[taskRoleArn,executionRoleArn],platform:runtimePlatform,storage:ephemeralStorage,volumes:volumes[].{name:name,host:host,efs:efsVolumeConfiguration.fileSystemId},containers:containerDefinitions[].{name:name,image:image,user:user,readonly:readonlyRootFilesystem,privileged:privileged,mounts:mountPoints,volumesFrom:volumesFrom,linux:linuxParameters,ports:portMappings,stopTimeout:stopTimeout,secretReferences:secrets[].{name:name,reference:valueFrom}}}";
const serviceFields = "services[].{arn:serviceArn,name:serviceName,definition:taskDefinition,status:status,desired:desiredCount,running:runningCount,pending:pendingCount,exec:enableExecuteCommand,network:networkConfiguration,serviceConnect:serviceConnectConfiguration.enabled,deployments:deployments[].{status:status,definition:taskDefinition,desired:desiredCount,running:runningCount,pending:pendingCount,rollout:rolloutState,failed:failedTasks}}";
const tasksFields = "tasks[].{arn:taskArn,group:group,definition:taskDefinitionArn,platform:platformVersion,status:lastStatus,health:healthStatus,exec:enableExecuteCommand,containers:containers[].{name:name,digest:imageDigest,health:healthStatus,status:lastStatus},enis:attachments[].details[?name=='networkInterfaceId'].value}";


type CoverageStatus = "observed" | "unavailable" | "mismatch";
type Counts = { desired?: number; running?: number; pending?: number };
type Deployment = Counts & { status?: string; definition?: string; rollout?: string; failed?: number };
type Service = Counts & {
  arn?: string; name?: string; definition?: string; status?: string; exec?: boolean; deployments?: Deployment[];
};
type Container = { name?: string; digest?: string; health?: string; status?: string };
type RunningTask = {
  arn?: string; group?: string; definition?: string; platform?: string; status?: string; health?: string;
  exec?: boolean; containers?: Container[];
};

function workloadCoverage(config: PilotConfig, role: PilotRole, stack: string, service: Service | undefined,
  taskIds: string[] | undefined, tasks: RunningTask[], clusterReady: boolean) {
  const name = stack + "-" + role;
  const expectedDesired = config.workloads[role].desired;
  const currentTaskDefinition = service?.definition || null;
  const expectedImageDigest = config.workloads[role].image.split("@")[1]!;
  const observedImageDigests = [...new Set(tasks.flatMap(task => task.containers ?? [])
    .flatMap(container => container.digest ? [container.digest] : []))].sort();
  const reasons: string[] = [];
  const mismatches: string[] = [];
  const matchesCounts = (item: Counts) =>
    item.desired === expectedDesired && item.running === expectedDesired && item.pending === 0;
  if (!clusterReady) reasons.push("cluster-unavailable");
  if (expectedDesired <= 0) reasons.push("desired-count-zero");
  if (!service?.arn || service.status !== "ACTIVE") reasons.push("active-service-unavailable");
  else if (service.arn !== `arn:aws:ecs:${config.region}:${config.account}:service/${stack}/${name}`) {
    mismatches.push("unexpected-service-arn");
  }
  if (!service || !matchesCounts(service)) reasons.push("service-counts");
  if (service?.exec === true) mismatches.push("service-exec-enabled");
  else if (service?.exec !== false) reasons.push("service-exec-unavailable");

  const deployment = service?.deployments?.[0];
  if (!currentTaskDefinition || service?.deployments?.length !== 1 || deployment?.status !== "PRIMARY" ||
      deployment.definition !== currentTaskDefinition || deployment.rollout !== "COMPLETED" ||
      deployment.failed !== 0 || !matchesCounts(deployment)) reasons.push("primary-rollout-incomplete");
  const definitionPrefix = `arn:aws:ecs:${config.region}:${config.account}:task-definition/${name}:`;
  if (currentTaskDefinition && (!currentTaskDefinition.startsWith(definitionPrefix) ||
      !/^[1-9]\d*$/u.test(currentTaskDefinition.slice(definitionPrefix.length)))) mismatches.push("unexpected-task-family");

  const listed = new Set(taskIds ?? []);
  const described = new Set(tasks.map(task => task.arn));
  const allTasksObserved = taskIds?.length === expectedDesired && listed.size === expectedDesired &&
    tasks.length === expectedDesired && described.size === expectedDesired &&
    tasks.every(task => task.arn && listed.has(task.arn));
  if (!allTasksObserved) reasons.push("task-observations-incomplete");

  let allImagesObserved = Boolean(allTasksObserved && expectedDesired > 0);
  let healthyRunning = 0;
  for (const task of tasks) {
    if (!task.group) reasons.push("task-group-unavailable");
    else if (task.group !== "service:" + name) mismatches.push("unexpected-task-group");
    if (!task.definition) reasons.push("task-definition-unavailable");
    else if (currentTaskDefinition && task.definition !== currentTaskDefinition) mismatches.push("stale-task-definition");
    if (task.status !== "RUNNING" || task.health !== "HEALTHY") reasons.push("task-not-running-and-healthy");
    if (task.platform !== "1.4.0") reasons.push("fargate-platform-unverified");
    if (task.exec === true) mismatches.push("task-exec-enabled");
    else if (task.exec !== false) reasons.push("task-exec-unavailable");

    const containers = task.containers ?? [];
    const workload = containers.find(container => container.name === role);
    if (containers.some(container => container.name !== role) || containers.length > 1) {
      mismatches.push("unexpected-container");
      allImagesObserved = false;
    }
    if (!workload || !workload.digest) {
      allImagesObserved = false;
      reasons.push("expected-container-image-unavailable");
    }
    if (workload && (workload.health !== "HEALTHY" || workload.status !== "RUNNING")) {
      reasons.push("container-not-running-and-healthy");
    }
    if (task.status === "RUNNING" && task.health === "HEALTHY" && containers.length === 1 &&
        workload?.health === "HEALTHY" && workload.status === "RUNNING") healthyRunning++;
  }
  const imageMismatch = observedImageDigests.some(digest => digest !== expectedImageDigest);
  if (imageMismatch) mismatches.push("unexpected-image-digest");
  const status: CoverageStatus = mismatches.length ? "mismatch" : reasons.length ? "unavailable" : "observed";
  return {
    role, expectedDesired, observedRunning: service?.running ?? null,
    healthyRunning: taskIds ? healthyRunning : null,
    currentTaskDefinition, expectedImageDigest, observedImageDigests, status,
    reasons: [...new Set([...mismatches, ...reasons])],
    imageStatus: imageMismatch ? "mismatch" : allImagesObserved ? "matches" : "unavailable"
  } as const;
}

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

  const services = observe("services", "ecs", "describe-services", "--cluster", stackName,
    "--services", ...roles.map(role => stackName + "-" + role), "--query", serviceFields) as Service[] | undefined;
  const definitions = new Set<string>();
  const workloadResults = roles.map(role => {
    const name = stackName + "-" + role;
    const matching = Array.isArray(services) ? services.filter(service => service.name === name) : [];
    const service = matching.length === 1 ? matching[0] : undefined;
    const listed = observe("runningTaskIds/" + role, "ecs", "list-tasks", "--cluster", stackName,
      "--service-name", name, "--desired-status", "RUNNING", "--query", "taskArns");
    const taskIds = Array.isArray(listed) && listed.every(id => typeof id === "string" && id.length) ?
      listed as string[] : undefined;
    const running: RunningTask[] = [];
    for (let i = 0; taskIds && i < taskIds.length; i += 100) {
      const tasks = observe(`runningTasks/${role}/${i}`, "ecs", "describe-tasks", "--cluster", stackName,
        "--tasks", ...taskIds.slice(i, i + 100), "--query", tasksFields);
      if (Array.isArray(tasks)) running.push(...tasks);
    }
    for (const item of [...running, service]) {
      if (item?.definition) definitions.add(item.definition);
    }
    return workloadCoverage(config, role, stackName, service, taskIds, running,
      Array.isArray(cluster) && cluster.length === 1 && cluster[0]?.status === "ACTIVE");
  });
  const imageDigests = Object.fromEntries(workloadResults.map(result => [result.role, {
    expected: result.expectedImageDigest, observed: result.observedImageDigests, status: result.imageStatus
  }]));
  const workloads = Object.fromEntries(workloadResults.map(({ imageStatus: _imageStatus, ...result }) =>
    [result.role, result])) as Record<PilotRole, Omit<ReturnType<typeof workloadCoverage>, "imageStatus">>;
  const runningTaskCoverage: CoverageStatus = workloadResults.some(result => result.status === "mismatch") ? "mismatch" :
    workloadResults.every(result => result.status === "observed") ? "observed" : "unavailable";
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
    workloads, runningTaskCoverage,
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
