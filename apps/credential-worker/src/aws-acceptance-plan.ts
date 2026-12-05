import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { z } from "zod";
import { AwsCustomerIdentity, AwsSetupPrincipal, AwsSetupStatus } from "@agentcontext/contracts";
import { lambdaResource } from "@agentcontext/domain";

const label = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u);
const reference = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u);
const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const region = AwsSetupStatus.shape.stackRegion;
const utc = z.string().datetime();
const exactFunction = z.string().max(256).refine(arn => !!lambdaResource(arn,arn.split(":")[3]));
const provider = z.discriminatedUnion("type", [
  z.object({ type: z.literal("mongodb"), deployment: label }).strict(),
  z.object({ type: z.literal("aws-secrets-manager"), region, account: AwsCustomerIdentity.shape.accountId,
    kmsKeyArn: z.string().max(256).optional() }).strict()
]);
const maxDeploymentMs = 4 * 60 * 60 * 1000;
export const acceptanceCategories = [
  "read-only", "deployment", "fixture", "trust-change", "session-revocation", "cleanup"
] as const;
export const acceptanceGates = [
  "offline-plan", "approved-scope", "selected-provider", "physical-isolation", "protected-channel",
  "workload-identity", "customer-trust", "activation", "inventory", "configuration", "metrics", "logs",
  "excluded-resource", "scoped-cache", "share-withdrawal", "installation-withdrawal", "trust-withdrawal",
  "session-revocation", "natural-expiry", "investigation", "publication", "historical-disclosure", "recovery",
  "cleanup", "independent-review"
] as const;
export const acceptancePlan = z.object({
  schemaVersion: z.literal(1),
  baselineSha: sha,
  candidateSha: sha,
  deploymentId: label,
  namespace: label,
  database: z.string().regex(/^ac_m68e_[a-z0-9_]{1,50}$/u),
  organisationId: reference,
  workspaceId: reference,
  connectorId: AwsSetupStatus.shape.id,
  account: AwsCustomerIdentity.shape.accountId,
  partition: AwsSetupStatus.shape.partition,
  dedicatedNonProduction: z.literal(true),
  region,
  workloadPrincipal: AwsSetupPrincipal,
  workloadRoleId: AwsCustomerIdentity.shape.roleId,
  customerRoleArn: AwsSetupPrincipal,
  customerRoleId: AwsCustomerIdentity.shape.roleId,
  provider,
  approvedFunctions: z.array(exactFunction).min(1).max(4),
  excludedFunction: exactFunction,
  maximumProviderRequests: z.number().int().min(1).max(250),
  maximumCostUsdMicros: z.number().int().positive().max(20_000_000),
  maximumDurationSeconds: z.number().int().min(1).max(3600),
  maximumObservationAttempts: z.number().int().min(1).max(12),
  observationIntervalSeconds: z.number().int().min(5).max(60)
}).strict().superRefine((plan, ctx) => {
  const resources = [...plan.approvedFunctions,plan.excludedFunction];
  const invalidScope = plan.customerRoleArn.split(":")[4] !== plan.account ||
    !/\/agentcontext\/AgentContext-[a-f0-9]{40}$/u.test(plan.customerRoleArn) ||
    plan.customerRoleArn === plan.workloadPrincipal || plan.customerRoleId === plan.workloadRoleId ||
    resources.some(arn => {
      const resource = lambdaResource(arn,arn.split(":")[3]);
      return resource?.accountId !== plan.account || resource.region !== plan.region;
    }) || new Set(resources).size !== resources.length;
  const invalidStorage = plan.provider.type === "mongodb" ? plan.provider.deployment !== plan.deploymentId :
    !["eu-west-1","us-east-1","us-west-2"].includes(plan.provider.region) ||
    plan.provider.account !== plan.workloadPrincipal.split(":")[4] ||
    !!plan.provider.kmsKeyArn && (!plan.provider.kmsKeyArn.startsWith("arn:aws:kms:"+plan.provider.region+":"+plan.provider.account+":key/") ||
      !/\/([a-f0-9-]{36}|mrk-[a-f0-9]{32})$/u.test(plan.provider.kmsKeyArn));
  if (invalidScope || invalidStorage || plan.maximumObservationAttempts * plan.observationIntervalSeconds > plan.maximumDurationSeconds) {
    ctx.addIssue({ code: "custom",message: "Invalid controlled acceptance scope" });
  }
});

const entry = z.object({
  category: z.enum(acceptanceCategories),operator: reference,reference,
  approvedAt: utc,expiresAt: utc
}).strict();
const liveApproval = z.object({
  schemaVersion: z.literal(1),
  scopeDigest: digest,
  enrollmentDigest: digest.optional(),
  evidence: z.object({
    selectedProvider: digest,
    physicalIsolation: digest.optional()
  }).strict(),
  approvals: z.array(entry).min(1).max(acceptanceCategories.length)
}).strict();
const evidenceRecord = z.object({
  schemaVersion: z.literal(1),
  scopeDigest: digest,
  candidateSha: sha,
  baselineSha: sha,
  deploymentId: label,
  actualDeploymentDigest: digest.optional(),
  selectedProvider: z.enum(["mongodb","aws-secrets-manager"]),
  mode: z.enum(["fixture","controlled-live"]),
  startedAt: utc,
  completedAt: utc,
  providerRequests: z.number().int().min(0).max(250),
  approvalReferences: z.array(reference).max(acceptanceCategories.length),
  gates: z.array(z.object({
    id: z.enum(acceptanceGates),
    status: z.enum(["observed","failed","not-run","blocked"]),
    evidenceDigests: z.array(digest).max(10)
  }).strict()).length(acceptanceGates.length)
}).strict();

export type AcceptancePlan = z.output<typeof acceptancePlan>;
export type AcceptanceCategory = typeof acceptanceCategories[number];

export function planDigest(plan: AcceptancePlan) {
  const parsed = acceptancePlan.parse(plan);
  return createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
}

export function validateScopedApproval(raw: unknown, plan: AcceptancePlan, category: AcceptanceCategory, now: number) {
  const grant = liveApproval.parse(raw);
  const selected = grant.approvals.find(entry => entry.category === category);
  if (!selected || grant.scopeDigest !== planDigest(plan) ||
      new Set(grant.approvals.map(entry => entry.category)).size !== grant.approvals.length ||
      !Number.isFinite(now) || Date.parse(selected.approvedAt) > now || Date.parse(selected.expiresAt) <= now ||
      Date.parse(selected.expiresAt) - Date.parse(selected.approvedAt) > maxDeploymentMs ||
      Date.parse(selected.approvedAt) + plan.maximumDurationSeconds * 1000 <= now) throw new Error("Invalid operator approval");
  if (category === "read-only" && !grant.evidence.physicalIsolation) throw new Error("Missing physical isolation evidence");
  return { enrollmentDigest: grant.enrollmentDigest,
    expiresAt: Math.min(Date.parse(selected.expiresAt),Date.parse(selected.approvedAt) + plan.maximumDurationSeconds * 1000) };
}

export function validateLiveApproval(raw: unknown, plan: AcceptancePlan, category: AcceptanceCategory, now: number) {
  const grant = validateScopedApproval(raw,plan,category,now);
  if (!grant.enrollmentDigest) throw new Error("Missing approved enrollment receipt");
  return { ...grant,enrollmentDigest: grant.enrollmentDigest };
}

export function describePlan(plan: AcceptancePlan) {
  return {
    mode: "plan",scopeDigest: planDigest(plan),scope: plan,providerRequestsMade: 0,
    defaultLogGroups: plan.approvedFunctions.map(arn => "/aws/lambda/" + lambdaResource(arn,arn.split(":")[3])!.name),
    metrics: ["Invocations","Errors","Duration","Throttles","ConcurrentExecutions"],
    approvedReads: ["sts:GetCallerIdentity","sts:AssumeRole","lambda:ListFunctions","lambda:GetFunctionConfiguration",
      "cloudwatch:GetMetricStatistics","logs:FilterLogEvents",
      ...(plan.provider.type === "aws-secrets-manager" ? ["secretsmanager:GetSecretValue"] : [])],
    requestEnvelope: {
      startupIdentity: 1, maximumSdkCallsPerAction: 8, coldSessionStsCallsPerScope: 3,
      maxObservationAttempts: plan.maximumObservationAttempts,
      maximumProviderRequests: plan.maximumProviderRequests
    },
    approvalCategories: acceptanceCategories,
    gates: acceptanceGates.map(id => ({ id,status: id === "offline-plan" ? "passed" : "not-run" }))
  };
}

export function verifyEvidence(raw: unknown, plan: AcceptancePlan) {
  const evidence = evidenceRecord.parse(raw);
  if (evidence.scopeDigest !== planDigest(plan) || evidence.candidateSha !== plan.candidateSha || evidence.baselineSha !== plan.baselineSha ||
      evidence.deploymentId !== plan.deploymentId || evidence.selectedProvider !== plan.provider.type ||
      evidence.providerRequests > plan.maximumProviderRequests || Date.parse(evidence.completedAt) < Date.parse(evidence.startedAt) ||
      (evidence.mode === "controlled-live" && (!evidence.actualDeploymentDigest || !evidence.approvalReferences.length)) ||
      new Set(evidence.gates.map(gate => gate.id)).size !== acceptanceGates.length ||
      evidence.gates.some(gate => (gate.status === "observed" || gate.status === "failed") && !gate.evidenceDigests.length)) {
    throw new Error("Evidence does not match plan");
  }
  return { ...evidence,verification: "record-structure-verified",requiresIndependentEvidenceReview: true };
}

export function authenticatedMongoUri(uri: string) {
  const match = /^mongodb(\+srv)?:\/\/([^/?#]+)(?:\/[^?#]*)?(?:\?([^#]*))?$/u.exec(uri);
  if (!match) throw new Error("Invalid controlled MongoDB URI");
  const parameters = new Map<string,string>();
  for (const [name,value] of new URLSearchParams(match[3])) {
    const key = name.toLowerCase();
    if (parameters.has(key)) throw new Error("Duplicate MongoDB URI option");
    parameters.set(key,value.toLowerCase());
  }
  const tls = [parameters.get("tls"),parameters.get("ssl")].filter(value => value !== undefined);
  const insecure = ["tlsinsecure","tlsallowinvalidcertificates","tlsallowinvalidhostnames","tlsdisablecertificaterevocationcheck",
    "tlsdisableocspendpointcheck"];
  const authenticated = /^.+:.+@[^@]+$/u.test(match[2]!) || parameters.get("authmechanism") === "mongodb-x509";
  if (!authenticated || tls.some(option => option !== "true") || !match[1] && !tls.length ||
      insecure.some(option => parameters.has(option) && parameters.get(option) !== "false")) throw new Error("Unsafe controlled MongoDB URI");
  return uri;
}

export async function readAcceptanceFile(path: string) {
  const handle = await open(path,"r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 16_384) throw new Error("Invalid acceptance file");
    const buffer = Buffer.alloc(16_385);
    const { bytesRead } = await handle.read(buffer,0,buffer.length,0);
    if (bytesRead !== stat.size) throw new Error("Invalid acceptance file");
    return JSON.parse(buffer.toString("utf8",0,bytesRead)) as unknown;
  } finally { await handle.close(); }
}
