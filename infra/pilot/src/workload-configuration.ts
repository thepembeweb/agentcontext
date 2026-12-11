import type { PilotConfig, PilotRole } from "./config";

export function mongoBootstrapValueFrom(ref: { arn: string; version: string }) {
  return ref.arn + "::" + ref.version;
}

export function workloadEnvironment<T>(config: PilotConfig, role: PilotRole, references: {
  queueUrl: T; deadLetterQueueUrl: T; artifactBucket: T;
}): Record<string, string | T> {
  const { mongo, region, account, deployment, provider } = config;
  const env: Record<string, string | T> = {
    AGENTCONTEXT_PILOT: "true", TSX_DISABLE_CACHE: "1", MONGODB_ENVIRONMENT: "production",
    MONGODB_DATABASE: mongo.database, MONGODB_EXPECTED_USERNAME: mongo.identities[role].username,
    MONGODB_CONNECT_MS: String(mongo.connectMs), MONGODB_SELECT_MS: String(mongo.selectMs),
    MONGODB_OPERATION_MS: String(mongo.operationMs), AWS_REGION: region
  };
  if (role === "api") Object.assign(env, {
    AGENTCONTEXT_ORGANISATION_ID: mongo.organisationId, AGENTCONTEXT_API_ORIGIN: "https://" + config.network.apiHost,
    AGENTCONTEXT_ALB_PROXY_CIDR: config.network.vpcCidr
  });
  if (role === "publisher" || role === "execution") Object.assign(env, {
    EXECUTION_QUEUE_URL: references.queueUrl, EXECUTION_DLQ_URL: references.deadLetterQueueUrl,
    WORKER_CONCURRENCY: "1", WORKER_SHUTDOWN_MS: "45000"
  });
  if (role === "execution") Object.assign(env, {
    M611B_BUCKET: references.artifactBucket, M611B_DEPLOYMENT: deployment, M611B_ACCOUNT_ID: account,
    WORKER_COMPOSITION: "apps/api/src/pilot-execution.ts"
  });
  if (role === "credential") Object.assign(env, {
    SECRET_MANAGEMENT_PROVIDER: provider.kind, CREDENTIAL_PROVIDER_MODE: "live", SECRET_DEPLOYMENT_ID: deployment,
    ...(provider.kind === "mongodb" ? {
      PILOT_VAULT_KEYS: JSON.stringify(provider.keys), PILOT_RECEIPT_KEY: JSON.stringify(provider.receiptKey),
      SECRET_ACTIVE_KEY_ID: provider.activeKeyId
    } : {
      CREDENTIAL_REGION: region, CREDENTIAL_AWS_ACCOUNT: account, CREDENTIAL_NAMESPACE: provider.namespace,
      ...(provider.kmsKeyArn && { CREDENTIAL_KMS_KEY: provider.kmsKeyArn })
    })
  });
  return env;
}
