import { randomBytes } from "node:crypto";
import { MongoAwsSetup, MongoCredentialLifecycle, type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { SecretFailure } from "@agentcontext/credential-management";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import { canManageAwsSetup, credentialPermission } from "./permission";
import { composeStorage } from "./provider";
import { onboardingProvider } from "./aws-verification";
import { verificationSdk } from "./aws-verification-sdk";

export async function composeAwsSetup(runtime: MongoInfrastructure, clock: Clock, ids: IdGenerator, env: NodeJS.ProcessEnv) {
  const principal = env.AWS_SETUP_ACTION_ROLE_ARN;
  if (!principal || !env.CREDENTIAL_RECEIPT_KEY?.match(/^[a-f0-9]{64}$/u)) throw new SecretFailure("invalid-configuration");
  const enabled = env.AWS_ONBOARDING_VERIFICATION;
  if (enabled !== undefined && !["disabled","enabled"].includes(enabled)) throw new SecretFailure("invalid-configuration");
  const verifier = enabled === "enabled" ? onboardingProvider(verificationSdk(env.AWS_VERIFICATION_CREDENTIAL_FILE ?? ""),
    clock,principal,env.AWS_VERIFICATION_WORKLOAD_ROLE_ID ?? "") : undefined;
  const receiptKey = Buffer.from(env.CREDENTIAL_RECEIPT_KEY,"hex");
  const storage = await composeStorage(runtime,env,clock,receiptKey);
  const lifecycle = new MongoCredentialLifecycle(runtime,clock,ids,credentialPermission(clock),receiptKey,storage.provider,storage.loadVault);
  return new MongoAwsSetup(runtime,clock,ids,lifecycle,storage,{ trustedPrincipal: principal,receiptKey,
    randomNonce: () => randomBytes(32).toString("hex"),
    canManage: canManageAwsSetup,...(verifier && { verifier }) });
}
