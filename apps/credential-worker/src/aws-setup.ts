import { randomBytes } from "node:crypto";
import { acceptancePlan, authenticatedMongoUri, readAcceptanceFile, validateScopedApproval,
  type AcceptanceCategory, type AcceptancePhase } from "./aws-acceptance-plan";
import { acceptanceSnapshot, checkDeployment } from "./aws-acceptance-deployment";
import { claimAcceptanceBudget } from "./aws-acceptance-budget";
import { readFile } from "node:fs/promises";
import { MongoAwsSetup, MongoCredentialLifecycle, type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { SecretFailure } from "@agentcontext/credential-management";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import { canManageAwsSetup, credentialPermission } from "./permission";
import { composeStorage } from "./provider";
import { observedRole, onboardingProvider } from "./aws-verification";
import { verificationSdk } from "./aws-verification-sdk";

export async function composeAwsSetup(runtime: MongoInfrastructure, clock: Clock, ids: IdGenerator, env: NodeJS.ProcessEnv,
  category: AcceptanceCategory = "read-only",phase: AcceptancePhase = "onboarding") {
  const principal = env.AWS_SETUP_ACTION_ROLE_ARN;
  if (!principal || !env.CREDENTIAL_RECEIPT_KEY?.match(/^[a-f0-9]{64}$/u)) throw new SecretFailure("invalid-configuration");
  const enabled = env.AWS_ONBOARDING_VERIFICATION;
  if (enabled !== undefined && !["disabled","enabled"].includes(enabled)) throw new SecretFailure("invalid-configuration");
  const roleId = env.AWS_VERIFICATION_WORKLOAD_ROLE_ID ?? "";
  const transport = enabled === "enabled" ? verificationSdk(env.AWS_VERIFICATION_CREDENTIAL_FILE ?? "") : undefined;
  const controlled = env.AWS_ACCEPTANCE_MODE === "controlled-live" && transport ? await (async () => {
    const { AWS_ACCEPTANCE_PLAN_FILE: scopeFile,AWS_ACCEPTANCE_APPROVAL_FILE: approvalFile,
      AWS_ACCEPTANCE_RUN_ID: runId,AWS_ACCEPTANCE_MANIFEST_FILE: manifestFile,AWS_ACCEPTANCE_CHANNEL_FILE: channelFile } = env;
    if (!scopeFile || !approvalFile || !runId || !manifestFile || !channelFile) throw new SecretFailure("invalid-configuration");
    authenticatedMongoUri(env.MONGODB_URI ?? "");
    const plan = acceptancePlan.parse(await readAcceptanceFile(scopeFile));
    const approval = acceptanceSnapshot(approvalFile),manifest = acceptanceSnapshot(manifestFile);
    const grant = validateScopedApproval(approval.value,plan,phase,category,runId,clock.now().getTime());
    checkDeployment(manifest.value,plan,grant,(await readFile(channelFile,"utf8")).trim());
    if (env.AWS_ACCEPTANCE_CANDIDATE_SHA !== plan.candidateSha || runtime.db.databaseName !== plan.database ||
        plan.workloadPrincipal !== principal || plan.workloadRoleId !== roleId ||
        env.CREDENTIAL_PROVIDER_MODE !== "live" || env.CREDENTIAL_NAMESPACE !== plan.namespace ||
        env.SECRET_MANAGEMENT_PROVIDER !== plan.provider.type ||
        (plan.provider.type === "mongodb" && env.SECRET_DEPLOYMENT_ID !== plan.provider.deployment) ||
        (plan.provider.type === "aws-secrets-manager" && (env.CREDENTIAL_REGION !== plan.provider.region ||
          env.CREDENTIAL_AWS_ACCOUNT !== plan.provider.account || (env.CREDENTIAL_KMS_KEY || undefined) !== plan.provider.kmsKeyArn)))
      throw new SecretFailure("invalid-configuration");
    const budget = await claimAcceptanceBudget(grant,clock,() => approval.current() && manifest.current());
    const reserve = () => {
      try { budget.reserve(); } catch { throw new SecretFailure("access-denied"); }
    };
    return { ...plan,installationId: plan.connectorId,reserve };
  })() : undefined;
  if (env.AWS_ACCEPTANCE_MODE === "controlled-live" && !controlled) throw new SecretFailure("invalid-configuration");
  const verifier = transport ? onboardingProvider(transport,clock,principal,roleId,controlled) : undefined;
  const receiptKey = Buffer.from(env.CREDENTIAL_RECEIPT_KEY,"hex");
  const selected = controlled?.provider;
  const storage = await composeStorage(runtime,env,clock,receiptKey,controlled && selected?.type === "aws-secrets-manager" && transport ? {
    async session() {
      const deadline = AbortSignal.timeout(5_000);
      const keys = await transport.workload(deadline);
      if (clock.now().getTime() >= keys.expiration.getTime()) throw new SecretFailure("access-denied");
      controlled.reserve();
      const caller = await transport.caller(keys,selected.region,deadline);
      if (observedRole(caller,selected.account,principal.split("/").at(-1)!) !== roleId) throw new SecretFailure("access-denied");
      return keys;
    },
    reserve() { controlled.reserve(); return () => {}; }
  } : undefined);
  const lifecycle = new MongoCredentialLifecycle(runtime,clock,ids,credentialPermission(clock),receiptKey,storage.provider,storage.loadVault);
  return new MongoAwsSetup(runtime,clock,ids,lifecycle,storage,{ trustedPrincipal: principal,receiptKey,
    randomNonce: () => randomBytes(32).toString("hex"),
    canManage: canManageAwsSetup,...(verifier && { verifier }) });
}
