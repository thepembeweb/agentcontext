import type { MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { confirmDeployment,loadKeyring,mongoAdministration,mongoInspection,mongoResolution,mongoRetirement,validDeployment,vaultAccess,verifyProviderCompatibility } from "@agentcontext/adapters-mongodb/secrets";
import * as aws from "@agentcontext/adapters-secrets-manager";
import { configuredProvider,SecretFailure } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";

export function mountSettings(env: NodeJS.ProcessEnv) {
  return { directory: env.SECRET_KEY_DIRECTORY,active: env.SECRET_ACTIVE_KEY_ID,
    retained: env.SECRET_RETAINED_KEY_IDS?.split(",") ?? [] };
}
export async function composeStorage(runtime: MongoInfrastructure,env: NodeJS.ProcessEnv,clock: Clock,receiptKey?: Uint8Array,explicit?: aws.PilotTransport) {
  const provider = configuredProvider(env.SECRET_MANAGEMENT_PROVIDER);
  if (provider === "aws-secrets-manager") {
    const settings: aws.Settings = { region: env.CREDENTIAL_REGION as aws.Settings["region"],account: env.CREDENTIAL_AWS_ACCOUNT ?? "",
      environment: env.CREDENTIAL_NAMESPACE ?? "",mode: env.CREDENTIAL_PROVIDER_MODE as aws.Settings["mode"],
      ...(env.CREDENTIAL_KMS_KEY && { kmsKeyArn: env.CREDENTIAL_KMS_KEY }) };
    await verifyProviderCompatibility(runtime.db,provider);
    // Construction validates the namespace and endpoint. It sends no provider request.
    aws.secretInspection(settings,undefined,explicit).close();
    return { provider,loadVault: undefined,writer: async () => aws.secretAdministration(settings,undefined,explicit),
      reader: async () => aws.secretResolution(settings,undefined,explicit),
      inspector: () => aws.secretInspection(settings,undefined,explicit),retirement: () => aws.secretRetirement(settings,undefined,explicit),
      status: async () => ({ provider,configuration: "ready",availability: "unprobed",liveServiceAcceptance: "deferred",
        deployedIsolation: "unverified",upstreamVerification: "connector-specific" }) };
  }
  const deployment = env.SECRET_DEPLOYMENT_ID;
  const mounts = mountSettings(env);
  const independentReceiptKey = receiptKey && Uint8Array.from(receiptKey);
  await verifyProviderCompatibility(runtime.db,provider);
  if (!deployment || !validDeployment(deployment)) throw new SecretFailure("invalid-configuration");
  const keys = () => loadKeyring(mounts,independentReceiptKey);
  const db = runtime.db;
  const close = () => { /* The composing workload owns its MongoDB client. */ };
  await confirmDeployment(db,deployment);
  const confirmed = async (write: boolean) => {
    const ring = await keys(), access = vaultAccess(deployment,ring);
    await access.confirm(db,write);
    return { ring,access };
  };
  return { provider,loadVault: async () => (await confirmed(true)).access,
    writer: async () => ({ ...mongoAdministration(runtime,deployment,(await confirmed(true)).ring,clock),close }),
    reader: async () => ({ ...mongoResolution(db,deployment,(await confirmed(false)).ring),close }),
    inspector: () => ({ ...mongoInspection(db,deployment),close }),retirement: () => ({ ...mongoRetirement(db,deployment),close }),
    status: async () => {
      const { ring } = await confirmed(true);
      await db.collection("secret_material").findOne({ deployment },{ projection: { _id: 1 },timeoutMS: 5000 });
      return { provider,configuration: "ready",availability: "reachable",activeKeyId: ring.active,supportedKeyIds: [ring.active,...mounts.retained],
        format: 1,deployedIsolation: "unverified",upstreamVerification: "connector-specific" };
    } };
}
