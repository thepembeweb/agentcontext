import { TimestampDto } from "@agentcontext/contracts/timestamp";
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
const utc = TimestampDto;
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

export const acceptancePhases = ["bootstrap","provider","onboarding","management","runtime","revocation","cleanup"] as const;
export type AcceptancePhase = typeof acceptancePhases[number];
const budgets = z.number().int().min(0).max(250);
const runName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);
const phases: Record<AcceptancePhase,readonly typeof acceptanceCategories[number][]> = {
  bootstrap: ["deployment"],provider: ["read-only"],onboarding: ["read-only"],management: ["read-only","deployment"],
  runtime: ["read-only"],revocation: ["read-only","trust-change","session-revocation"],cleanup: ["cleanup"]
};
const observation = z.object({
  id: reference,operatorAction: reference,
  mechanism: z.enum(["trust-withdrawal","session-revocation","natural-expiry"]),
  maximumAttempts: z.number().int().min(1).max(12),intervalSeconds: z.number().int().min(5).max(60)
}).strict();
const entry = z.object({
  approvalId: reference, runId: runName,phase: z.enum(acceptancePhases),
  category: z.enum(acceptanceCategories),operator: reference,reference,
  maximumProviderRequests: budgets,maximumDurationSeconds: z.number().int().min(1).max(3600),
  approvedAt: utc,expiresAt: utc,observation: observation.optional()
}).strict();
const liveApproval = z.object({
  schemaVersion: z.literal(2),campaignId: reference,
  scopeDigest: digest,candidateSha: sha,deploymentId: label,selectedProvider: provider,
  deploymentDigest: digest,
  enrollmentDigest: digest.optional(),
  approvals: z.array(entry).min(1).max(24)
}).strict();
export type AcceptanceAuthorization = Omit<z.output<typeof entry>,"approvedAt" | "expiresAt"> & {
  approvedAt: number; expiresAt: number; campaignId: string; deploymentId: string;
  deploymentDigest: string; scopeDigest: string; allocationDigest: string; enrollmentDigest?: string | undefined;
};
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

export function validateScopedApproval(raw: unknown,plan: AcceptancePlan,phase: AcceptancePhase,category: AcceptanceCategory,
  runId: string,now: number): AcceptanceAuthorization {
  const grant = liveApproval.parse(raw), entries = grant.approvals;
  const selected = entries.find(item => item.runId === runId && item.phase === phase && item.category === category);
  const validEntry = (item: typeof entries[number]) => {
    const duration = Date.parse(item.expiresAt) - Date.parse(item.approvedAt);
    const details = item.observation;
    return phases[item.phase].includes(item.category) && duration > 0 && duration <= maxDeploymentMs &&
      item.maximumDurationSeconds <= plan.maximumDurationSeconds &&
      (item.phase === "bootstrap" ? item.maximumProviderRequests === 0 : item.maximumProviderRequests > 0) &&
      (!details ? item.phase !== "revocation" : item.phase === "revocation" &&
        item.category === (details.mechanism === "trust-withdrawal" ? "trust-change" :
          details.mechanism === "session-revocation" ? "session-revocation" : "read-only") &&
        details.maximumAttempts <= plan.maximumObservationAttempts && details.intervalSeconds >= plan.observationIntervalSeconds &&
        details.maximumAttempts * details.intervalSeconds <= item.maximumDurationSeconds);
  };
  if (!selected || grant.scopeDigest !== planDigest(plan) || grant.candidateSha !== plan.candidateSha ||
      grant.deploymentId !== plan.deploymentId || JSON.stringify(grant.selectedProvider) !== JSON.stringify(plan.provider) ||
      new Set(entries.map(item => item.approvalId)).size !== entries.length ||
      new Set(entries.map(item => item.runId)).size !== entries.length || !entries.every(validEntry) ||
      entries.reduce((sum,item) => sum + item.maximumProviderRequests,0) > plan.maximumProviderRequests) throw new Error("Invalid campaign approval");
  const approvedAt = Date.parse(selected.approvedAt);
  const expiresAt = Math.min(Date.parse(selected.expiresAt),approvedAt + selected.maximumDurationSeconds * 1000);
  if (!(approvedAt <= now && now < expiresAt)) throw new Error("Invalid authorization window");
  // Sorted, complete allocation table. Runtime evidence and enrollment can be attached later,
  // but the deployment, scope and approved allocations cannot be edited in place.
  const allocationDigest = createHash("sha256").update(JSON.stringify([
    grant.campaignId,grant.deploymentId,grant.deploymentDigest,grant.scopeDigest,
    [...entries].sort((a,b) => a.approvalId.localeCompare(b.approvalId))
  ])).digest("hex");
  return { ...selected,approvedAt,expiresAt,campaignId: grant.campaignId,enrollmentDigest: grant.enrollmentDigest,
    deploymentId: grant.deploymentId,deploymentDigest: grant.deploymentDigest,scopeDigest: grant.scopeDigest,allocationDigest };
}

export function validateLiveApproval(raw: unknown,plan: AcceptancePlan,phase: AcceptancePhase,category: AcceptanceCategory,runId: string,now: number) {
  const grant = validateScopedApproval(raw,plan,phase,category,runId,now);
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
    phases: acceptancePhases,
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
