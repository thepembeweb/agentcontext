import { createHash,randomBytes,randomUUID } from "node:crypto";
import { fenceAwsSetupAuthority, MongoAwsSetup, MongoCredentialLifecycle, type Attribution, type AwsOnboardingProvider, type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import type { SecretRetirement } from "@agentcontext/credential-management";
import { canManageAwsSetup, credentialPermission } from "../src/permission";
import { clock,fixtureStorage } from "./fixture";

export const awsSetupInput = {
  accountId: "000000000000",partition: "aws",accessProfile: "lambda-cloudwatch-readonly-v1",
  enabledRegions: ["us-east-1","af-south-1"],stackRegion: "eu-west-1",operationId: "initial-setup"
} satisfies Parameters<MongoAwsSetup["create"]>[1];

type Storage = Awaited<ReturnType<typeof fixtureStorage>>;
type Ports = Pick<Storage,"provider"|"writer"|"reader"|"inspector">;
export async function awsSetupService(runtime: MongoInfrastructure, adapt: (ports: Ports) => Ports = ports => ports,
  nonce = () => randomBytes(32).toString("hex"), receiptKey?: Uint8Array, verifier?: AwsOnboardingProvider) {
  const key = receiptKey ?? createHash("sha256").update(`offline-setup-test/${runtime.db.databaseName}`).digest();
  const storage = await fixtureStorage(runtime);
  const ids = { next: () => randomUUID() };
  const lifecycle = new MongoCredentialLifecycle(runtime,clock,ids,credentialPermission(clock),key,storage.provider,storage.loadVault);
  const setup = new MongoAwsSetup(runtime,clock,ids,lifecycle,adapt(storage),{ receiptKey: key,randomNonce: nonce,
    trustedPrincipal: "arn:aws:iam::123456789012:role/agentcontext/controlled-fixture",
    canManage: canManageAwsSetup,...(verifier && { verifier }) });
  async function recover(who: Attribution,disabled: { id: string; setupRevision: number },
    action: Parameters<MongoCredentialLifecycle["recoverDisabledAwsSetup"]>[3], wrap: (port: SecretRetirement) => SecretRetirement = port => port) {
    const actor = { ...who,workspaceId: who.organisationId };
    const inspector = storage.inspector(), retirement = storage.retirement();
    try {
      return await lifecycle.recoverDisabledAwsSetup(actor,disabled.id,disabled.setupRevision,action,inspector,wrap(retirement),
        tx => fenceAwsSetupAuthority(tx,actor,clock,canManageAwsSetup,true));
    } finally { inspector.close(); retirement.close(); }
  }
  return { setup,lifecycle,storage,recover };
}
