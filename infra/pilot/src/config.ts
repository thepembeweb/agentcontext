import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import { RegionInfo } from "aws-cdk-lib/region-info";
import { z } from "zod";
import { pilotMongoUsername } from "../../../packages/adapters-mongodb/src/pilot-identity";
import { supportsSecretManagerRegion } from "../../../packages/adapters-secrets-manager/src/regions";

const name = z.string().regex(/^[a-z][a-z0-9-]{0,15}(?<!-)$/u);
const account = z.string().regex(/^\d{12}$/u);
const deployment = z.string().regex(/^[a-z][a-z0-9-]{0,23}(?<!-)$/u);
const region = z.string().regex(/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/u);
const keyId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u);
const label = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,63}$/u);
const ref = z.object({
  arn: z.string().regex(/^arn:aws:secretsmanager:[a-z0-9-]+:\d{12}:secret:[a-zA-Z0-9/_+=.@-]+-[a-zA-Z0-9]{6}$/u),
  version: z.string().regex(/^[a-zA-Z0-9-]{32,64}$/u)
}).strict();
const mongoIdentity = ref.extend({ username: z.string().regex(pilotMongoUsername) });
const arnKey = z.string().regex(/^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[0-9a-f-]{36}$/u);
const cidr = z.string().refine(value => {
  const [ip = "", bits = "", extra] = value.split("/");
  if (!isIPv4(ip) || !/^(?:[89]|[12]\d|3[0-2])$/u.test(bits) || extra !== undefined) return false;
  const [start, end] = span(value);
  return start === ipv4(ip) && ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"].some(block => {
    const [min, max] = span(block);
    return start >= min && end <= max;
  });
}, "Expected a canonical RFC1918 CIDR");
function ipv4(ip: string) {
  return ip.split(".").reduce((address, octet) => address * 256 + Number(octet), 0);
}
function span(block: string): [number, number] {
  const [ip = "", bits] = block.split("/");
  const size = 2 ** (32 - Number(bits));
  const start = Math.floor(ipv4(ip) / size) * size;
  return [start, start + size - 1];
}
const size = z.object({
  cpu: z.union([z.literal(256), z.literal(512), z.literal(1024)]),
  memoryMiB: z.union([z.literal(512), z.literal(1024), z.literal(2048), z.literal(3072), z.literal(4096)]),
  desired: z.number().int().min(0).max(1),
  image: z.string().regex(/^\d{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com\/[a-z0-9]+(?:[._/-][a-z0-9]+)*@sha256:[a-f0-9]{64}$/u)
}).strict().refine(({ cpu, memoryMiB }) =>
  cpu === 256 ? [512, 1024, 2048].includes(memoryMiB) :
    cpu === 512 ? [1024, 2048, 3072, 4096].includes(memoryMiB) : memoryMiB >= 2048,
"Invalid Fargate CPU and memory combination");
export const roles = ["api", "publisher", "execution", "credential"] as const;
export type PilotRole = typeof roles[number];

const schema = z.object({
  account, region, environment: name, deployment,
  tags: z.object({ Owner: label, CostCenter: label, Project: label }).strict(),
  network: z.object({
    vpcCidr: cidr,
    zones: z.tuple([z.string(), z.string()]),
    peerVpcId: z.string().regex(/^vpc-[a-f0-9]{17}$/u),
    peerAccount: account,
    peerRoleArn: z.string().regex(/^arn:aws:iam::\d{12}:role\/[a-zA-Z0-9/+=,.@_-]+$/u).optional(),
    peerCidr: cidr,
    ingressCidr: cidr,
    mongoCidr: cidr,
    mongoPort: z.number().int().min(1024).max(65535).default(27017),
    s3PrefixList: z.string().regex(/^pl-[a-f0-9]{8,17}$/u),
    certificateArn: z.string().regex(/^arn:aws:acm:[a-z0-9-]+:\d{12}:certificate\/[0-9a-f-]{36}$/u),
    privateHostedZoneId: z.string().regex(/^Z[A-Z0-9]{8,31}$/u),
    apiHost: z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]+$/u)
  }).strict(),
  mongo: z.object({
    database: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,60}$/u).refine(value => !["admin", "config", "local"].includes(value)),
    organisationId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
    connectMs: z.number().int().min(1000).max(10000).default(5000),
    selectMs: z.number().int().min(1000).max(10000).default(5000),
    operationMs: z.number().int().min(1000).max(15000).default(10000),
    identities: z.object({ api: mongoIdentity, publisher: mongoIdentity, execution: mongoIdentity, credential: mongoIdentity }).strict()
  }).strict(),
  provider: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("mongodb"), activeKeyId: keyId,
      keys: z.array(ref.extend({ id: keyId })).min(1).max(16), receiptKey: ref
    }).strict(),
    z.object({
      kind: z.literal("aws-secrets-manager"), namespace: name,
      tenantHex: z.string().regex(/^(?:[a-f0-9]{2}){1,128}$/u), kmsKeyArn: arnKey.optional()
    }).strict()
  ]),
  workloads: z.object({ api: size, publisher: size, execution: size, credential: size }).strict(),
  retention: z.object({
    logDays: z.union([z.literal(7), z.literal(14), z.literal(30), z.literal(60), z.literal(90)]),
    abortMultipartDays: z.number().int().min(1).max(30)
  }).strict(),
  artifactScopeHash: z.string().regex(/^[a-f0-9]{64}$/u),
  approval: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("review") }).strict(),
    z.object({
      mode: z.literal("approved"), reference: label, approvedBy: label, cleanupOwner: label,
      deploymentOperator: z.string().regex(/^[A-Za-z0-9_+=,.@-]{2,64}$/u),
      deploymentRoleArn: z.string().regex(/^arn:aws:iam::\d{12}:role\/[a-zA-Z0-9/+=,.@_-]+$/u),
      startsOn: z.string().date(), endsOn: z.string().date(), approvedMonthlyUsd: z.number().positive().finite(),
      estimatedMonthlyUsd: z.number().positive().finite(), estimatedInitialUsd: z.number().nonnegative().finite(),
      approvedInitialUsd: z.number().nonnegative().finite(),
      alertEmails: z.array(z.string().email().max(254)).max(5).default([])
    }).strict()
  ])
}).strict();

function documentIssues(config: z.output<typeof schema>, ctx: z.RefinementCtx, now: Date) {
  const { account, region, network, provider, mongo, workloads, approval } = config;
  const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: path.split("."), message });
  if (RegionInfo.get(region).partition !== "aws") issue("region", "Expected a known commercial AWS region");
  const regional = (arn: string, service: string) => arn.startsWith(`arn:aws:${service}:${region}:${account}:`);
  const registry = `${account}.dkr.ecr.${region}.amazonaws.com/`;
  const prefix = bootstrapPrefix(config);
  const refs = new Set<string>();
  const addRef = (path: string, reference: z.output<typeof ref>, relative: string) => {
    if (!regional(reference.arn, "secretsmanager") || !reference.arn.split(":secret:")[1]?.startsWith(prefix + relative + "-")) {
      issue(path, "Expected the designated same-account, same-region bootstrap secret ARN");
    }
    if (refs.has(reference.arn)) issue(path, "Bootstrap references must identify distinct secrets");
    refs.add(reference.arn);
  };
  const usernames = new Set<string>();
  for (const role of roles) {
    const { username } = mongo.identities[role];
    if (usernames.has(username)) issue(`mongo.identities.${role}.username`, "Expected a distinct workload username");
    usernames.add(username);
    addRef(`mongo.identities.${role}`, mongo.identities[role], `${role}-mongo`);
    if (!workloads[role].image.startsWith(registry)) issue(`workloads.${role}.image`, "Expected an immutable image in the deployment's private ECR");
  }
  if (!regional(network.certificateArn, "acm")) issue("network.certificateArn", "Certificate must belong to the deployment account and region");
  if (!network.zones.every(zone => zone.startsWith(region) && /^[a-z]$/u.test(zone.slice(region.length))) ||
      network.zones[0] === network.zones[1]) issue("network.zones", "Specify two distinct standard zones in the deployment region");
  const [localStart, localEnd] = span(network.vpcCidr);
  const [peerStart, peerEnd] = span(network.peerCidr);
  if (!/\/(?:1[6-9]|2[0-4])$/u.test(network.vpcCidr)) {
    issue("network.vpcCidr", "Use a /16 through /24 VPC range");
  }
  if (peerStart <= localEnd && localStart <= peerEnd) issue("network.peerCidr", "Pilot and peer ranges must be disjoint");
  for (const field of ["ingressCidr", "mongoCidr"] as const) {
    const [start, end] = span(network[field]);
    if (start < peerStart || end > peerEnd) issue(`network.${field}`, "Expected an explicitly routed peer CIDR");
  }
  if (network.peerAccount === account ? network.peerRoleArn !== undefined :
    !network.peerRoleArn?.startsWith(`arn:aws:iam::${network.peerAccount}:role/`)) {
    issue("network.peerRoleArn", "Set the matching acceptance role only for a cross-account peer");
  }
  if (provider.kind === "mongodb") {
    const ids = new Set(provider.keys.map(key => key.id));
    if (!ids.has(provider.activeKeyId) || ids.size !== provider.keys.length) issue("provider.keys", "Use distinct keys and include the active key");
    for (const key of provider.keys) addRef("provider.keys", key, `vault-${key.id}`);
    addRef("provider.receiptKey", provider.receiptKey, "vault-receipt");
  } else {
    if (provider.tenantHex !== Buffer.from(mongo.organisationId, "utf8").toString("hex")) {
      issue("provider.tenantHex", "Use the encoded pilot organisation ID");
    }
    if (!supportsSecretManagerRegion(region)) issue("region", "The selected secret provider does not support this region");
    if (provider.kmsKeyArn && !regional(provider.kmsKeyArn, "kms")) {
      issue("provider.kmsKeyArn", "Use a key in the deployment account and region");
    }
  }
  if (approval.mode === "approved") {
    if (!approval.deploymentRoleArn.startsWith(`arn:aws:iam::${account}:role/`)) issue("approval.deploymentRoleArn", "Expected a deployment role in the target account");
    if (approval.estimatedMonthlyUsd > approval.approvedMonthlyUsd || approval.estimatedInitialUsd > approval.approvedInitialUsd) {
      issue("approval", "Estimates exceed owner-approved spending");
    }
    const today = now.toISOString().slice(0, 10);
    if (approval.startsOn > today || approval.startsOn > approval.endsOn) {
      issue("approval.startsOn", "Owner approval is not yet valid");
    }
    if (approval.endsOn < today) issue("approval.endsOn", "Owner approval has expired");
  }
}

export type PilotConfig = z.output<typeof schema>;
export function bootstrapReferences(config: PilotConfig) {
  const database = roles.map(role => config.mongo.identities[role]);
  return config.provider.kind === "mongodb" ? [...database, ...config.provider.keys, config.provider.receiptKey] : database;
}

export function bootstrapPrefix(config: Pick<PilotConfig, "environment" | "deployment">) {
  return `agentcontext-pilot/${config.environment}/${config.deployment}/bootstrap/`;
}
export function parsePilotConfig(raw: unknown, now = new Date()): PilotConfig {
  const result = schema.superRefine((config, ctx) => documentIssues(config, ctx, now)).safeParse(raw);
  if (!result.success) {
    // Error details identify fields without echoing user-provided values or unknown keys.
    throw new Error(result.error.issues.map(issue => `${issue.path.join(".") || "config"}: ${issue.code === "unrecognized_keys" ? "Unexpected fields" : issue.message}`).join("\n"));
  }
  return result.data;
}
export function pilotName(config: PilotConfig) {
  return `ac-${config.environment}-${config.deployment}`;
}
export function shortName(config: PilotConfig) {
  return `ac-${createHash("sha256").update(pilotName(config)).digest("hex").slice(0, 16)}`;
}
