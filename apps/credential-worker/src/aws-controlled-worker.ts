import { MongoCredentialLifecycle, type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { secretResolution } from "@agentcontext/adapters-secrets-manager";
import { SecretFailure } from "@agentcontext/credential-management";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import type { AcceptancePlan } from "./aws-acceptance-plan";
import { AwsCredentialActionWorker, type AwsToolObservation } from "./aws-credentials";
import { awsToolSdk } from "./aws-tools-sdk";
import { observedRole, type SessionKeys } from "./aws-verification";
import { verificationSdk } from "./aws-verification-sdk";
import { credentialPermission } from "./permission";
import type { ScopedRevocationObservation } from "./aws-revocation-observation";
export { observeRevocation, revocationRequest, type ScopedRevocationObservation } from "./aws-revocation-observation";
import { composeStorage } from "./provider";

export { acceptancePlan, readAcceptanceFile, planDigest, validateLiveApproval } from "./aws-acceptance-plan";

export async function composeControlledAwsReads(runtime: MongoInfrastructure,plan: AcceptancePlan,
  enrollmentDigest: string, clock: Clock, ids: IdGenerator, env: NodeJS.ProcessEnv,
  reserve: () => void,observe?: (observation: AwsToolObservation) => void,
  revocation?: { functionArn: string; capture(observation: ScopedRevocationObservation): void }) {
  const invalid = (): never => { throw new SecretFailure("invalid-configuration"); };
  if (env.CREDENTIAL_PROVIDER_MODE !== "live" || env.CREDENTIAL_NAMESPACE !== plan.namespace ||
      env.MONGODB_DATABASE !== plan.database || env.SECRET_MANAGEMENT_PROVIDER !== plan.provider.type ||
      !env.CREDENTIAL_RECEIPT_KEY?.match(/^[a-f0-9]{64}$/u) ||
      (plan.provider.type === "mongodb" && env.SECRET_DEPLOYMENT_ID !== plan.provider.deployment)) return invalid();
  const receiptKey = Buffer.from(env.CREDENTIAL_RECEIPT_KEY,"hex");
  const sts = verificationSdk(env.AWS_VERIFICATION_CREDENTIAL_FILE ?? "",true);
  const countedSts = { workload: sts.workload,
    assume: (...args: Parameters<typeof sts.assume>) => { reserve(); return sts.assume(...args); },
    caller: (...args: Parameters<typeof sts.caller>) => { reserve(); return sts.caller(...args); }
  };
  const provider = plan.provider;
  if (provider.type === "aws-secrets-manager" &&
      (env.CREDENTIAL_REGION !== provider.region || env.CREDENTIAL_AWS_ACCOUNT !== provider.account ||
        (env.CREDENTIAL_KMS_KEY || undefined) !== provider.kmsKeyArn)) return invalid();
  const startedAt = clock.now().getTime();
  const identitySignal = AbortSignal.timeout(5_000);
  const workload = await sts.workload(identitySignal);
  if (workload.expiration.getTime() <= clock.now().getTime()) return invalid();
  const identity = await countedSts.caller(workload,plan.region,identitySignal);
  if (observedRole(identity,plan.workloadPrincipal.split(":")[4]!,plan.workloadPrincipal.split("/").at(-1)!) !== plan.workloadRoleId)
    return invalid();
  console.log(JSON.stringify({ event: "aws-workload-identity-verified",deploymentId: plan.deploymentId,
    durationMs: Math.max(0,clock.now().getTime()-startedAt) }));
  const storage = await composeStorage(runtime,env,clock,receiptKey);
  const lifecycle = new MongoCredentialLifecycle(runtime,clock,ids,credentialPermission(clock),receiptKey,storage.provider,storage.loadVault,enrollmentDigest);
  const reader = provider.type === "mongodb" ? storage.reader : async () => ({
    close() {},
    async readExact(reference: Parameters<Awaited<ReturnType<typeof storage.reader>>["readExact"]>[0],
      authentication: Parameters<Awaited<ReturnType<typeof storage.reader>>["readExact"]>[1], signal?: AbortSignal) {
      const timeout = AbortSignal.timeout(5_000);
      const active = signal ? AbortSignal.any([signal,timeout]) : timeout;
      const keys: SessionKeys = await sts.workload(active);
      if (keys.expiration.getTime() <= clock.now().getTime()) throw new SecretFailure("access-denied");
      const caller = await countedSts.caller(keys,provider.region,active);
      if (observedRole(caller,provider.account,plan.workloadPrincipal.split("/").at(-1)!) !== plan.workloadRoleId)
        throw new SecretFailure("access-denied");
      const scoped = secretResolution({ region: provider.region as "eu-west-1" | "us-east-1" | "us-west-2",
        account: provider.account,environment: plan.namespace,mode: "live",
        ...(env.CREDENTIAL_KMS_KEY && { kmsKeyArn: env.CREDENTIAL_KMS_KEY }) },undefined,
        { session: keys,reserve() { reserve(); return () => {}; } });
      try { return await scoped.readExact(reference,authentication,active); }
      finally { scoped.close(); }
    }
  });
  const sdk = awsToolSdk();
  return new AwsCredentialActionWorker(clock,ids,{ deployment: plan.deploymentId,namespace: plan.namespace,
    workloadPrincipal: plan.workloadPrincipal,workloadRoleId: plan.workloadRoleId,receiptKey,
    customerBinding: { roleArn: plan.customerRoleArn,roleId: plan.customerRoleId } },
  lifecycle,{ reader },countedSts,invalid,{
    list(...args) { reserve(); return sdk.list(...args); },
    configuration(...args) { reserve(); return sdk.configuration(...args); },
    metrics(...args) { reserve(); return sdk.metrics(...args); },
    logs(...args) { reserve(); return sdk.logs(...args); }
  },observe,revocation);
}
