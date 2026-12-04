import { SecretFailure } from "@agentcontext/credential-management";

export function workerDatabase(env: NodeJS.ProcessEnv) {
  const { MONGODB_URI: uri,MONGODB_DATABASE: database,CREDENTIAL_PROVIDER_MODE: mode } = env;
  if (!uri || !database || (mode !== "local-test" && mode !== "live")) throw new SecretFailure("invalid-configuration");
  if (mode === "local-test" && (!/^ac_m611a_test_[a-z0-9_]+$/u.test(database) ||
    uri !== "mongodb://127.0.0.1:27171/?replicaSet=acrs&directConnection=true")) throw new SecretFailure("invalid-configuration");
  return { uri,database,environment: mode === "local-test" ? "test" as const : "production" as const };
}
