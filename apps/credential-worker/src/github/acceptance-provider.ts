import { createHash } from "node:crypto";
import type { MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { SecretFailure,versionReference } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";
import { z } from "zod";
import { observedRole } from "../aws-verification";
import { verificationSdk } from "../aws-verification-sdk";
import { composeStorage } from "../provider";
import { githubDeploymentConfigurationHash, type GitHubDeploymentManifest } from "./acceptance-deployment";
import type { GitHubDeploymentPlan } from "./acceptance-plan";

const common = z.object({
  database: z.string().regex(/^ac_m69e_[a-z0-9_]{1,50}$/u),
  canary: z.string().regex(/^[a-f0-9]{64}$/u)
});
export const githubProviderConfiguration = z.discriminatedUnion("type",[
  common.extend({ type: z.literal("mongodb"),deployment: z.string().min(1).max(128) }).strict(),
  common.extend({
    type: z.literal("aws-secrets-manager"),account: z.string().regex(/^\d{12}$/u),
    region: z.enum(["eu-west-1","us-east-1","us-west-2"]),namespace: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u),
    kmsKey: z.string().max(256).optional(),roleName: z.string().regex(/^[\w+=,.@-]{1,64}$/u),
    roleId: z.string().regex(/^AROA[A-Z0-9]{12,32}$/u)
  }).strict()
]);
type Configuration = z.output<typeof githubProviderConfiguration>;
type ExplicitTransport = NonNullable<Parameters<typeof composeStorage>[4]>;
const deny = () => new SecretFailure("access-denied");

/** The canary is a dedicated, exact version under the approved organisation. It is never used for GitHub authentication. */
export function githubCanaryReference(plan: GitHubDeploymentPlan) {
  const connectorId = "m69e-provider-canary";
  return versionReference({
    organisationId: plan.scope.organisationId,workspaceId: null,ownerId: null,connectorId,originId: connectorId,
    provider: "github",authentication: "github-installation"
  },plan.campaign,plan.provider);
}

export function verifyGitHubProviderConfiguration(raw: unknown,manifest: GitHubDeploymentManifest,env: NodeJS.ProcessEnv) {
  const config = githubProviderConfiguration.parse(raw);
  if (githubDeploymentConfigurationHash(config) !== manifest.providerConfigurationDigest || config.type !== manifest.provider ||
      env.SECRET_MANAGEMENT_PROVIDER !== config.type || (config.type === "mongodb" ?
        env.SECRET_DEPLOYMENT_ID !== config.deployment :
        (env.CREDENTIAL_AWS_ACCOUNT !== config.account || env.CREDENTIAL_REGION !== config.region ||
          env.CREDENTIAL_NAMESPACE !== config.namespace || (env.CREDENTIAL_KMS_KEY || undefined) !== config.kmsKey))) throw deny();
  return config;
}

/** The caller supplies a canary reader under the selected protected provider role. */
export async function verifySelectedGitHubProvider(input: {
  database: MongoInfrastructure;
  plan: GitHubDeploymentPlan;
  configuration: Configuration;
  env: NodeJS.ProcessEnv;
  clock: Clock;
  transport?: ExplicitTransport;
}) {
  const { database,plan,configuration,env,clock,transport } = input;
  if (database.db.databaseName !== configuration.database || plan.provider !== configuration.type ||
      (configuration.type === "aws-secrets-manager" && env.CREDENTIAL_PROVIDER_MODE === "live" && !transport)) throw deny();
  const ref = githubCanaryReference(plan);
  const storage = await composeStorage(database,env,clock,undefined,transport);
  const reader = await storage.reader();
  try {
    const material = await reader.readExact(ref,"github-installation",AbortSignal.timeout(5000));
    if (material.authentication !== "github-installation" ||
        !material.privateKey.startsWith("ac-github-acceptance-canary-") ||
        createHash("sha256").update(material.privateKey).digest("hex") !== configuration.canary) throw deny();
    return githubDeploymentConfigurationHash(["agentcontext-github-canary-v1",ref,configuration.canary]);
  } finally { reader.close(); }
}

/** No ambient credential chain and no refresh after the approved temporary session expires. */
export async function approvedGitHubProviderSession(config: Extract<Configuration,{ type: "aws-secrets-manager" }>,
  credentialsFile: string,clock: Clock,reserveIdentity: () => void) {
  const sdk = verificationSdk(credentialsFile,true);
  const signal = AbortSignal.timeout(5000);
  const session = await sdk.workload(signal);
  const current = () => {
    if (!(clock.now().getTime() < session.expiration.getTime())) throw deny();
    return session;
  };
  current();
  reserveIdentity();
  const caller = await sdk.caller(session,config.region,signal);
  if (observedRole(caller,config.account,config.roleName) !== config.roleId) throw deny();
  current();
  return (reserve: () => void): ExplicitTransport => ({
    session: async () => current(),
    reserve() { current(); reserve(); return () => {}; }
  });
}
