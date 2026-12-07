import { QaProfileId } from "@agentcontext/contracts";

const externalConfiguration = /^(?:AWS_|GITHUB_(?:ACCEPTANCE_|TOKEN$|APP_|CLIENT_|PAT$|INSTALLATION_|OWNER$|API_|PROVIDER_|CREDENTIAL_)|GH_TOKEN$|OPENAI_|VOYAGE_|COHERE_|ATLASSIAN_|JIRA_|CONFLUENCE_|MONGODB_|MONGO_URL$|DATABASE_|DB_(?:HOST|NAME|PORT|URI|URL)$|AGENTCONTEXT_(?:BOOTSTRAP_PATH|API_ORIGIN|ORGANISATION_ID)$)|(?:_ENDPOINT(?:_URL)?|_PROVIDER_URL|_BASE_URL|_LIVE_DISPATCH)$/iu;

export class QaConfigurationError extends Error {}

export function rejectQaMode(env: NodeJS.ProcessEnv) {
  if (env.AGENTCONTEXT_QA_MODE !== undefined && env.AGENTCONTEXT_QA_MODE !== "false") {
    throw new QaConfigurationError("This application composition does not support QA mode");
  }
}

export function validateQaEnvironment(env: NodeJS.ProcessEnv, mode?: "mock" | "simulated") {
  if (env.AGENTCONTEXT_QA_MODE !== "true") throw new QaConfigurationError("Explicit QA mode is required");
  if ([env.NODE_ENV, env.APP_ENV, env.APP_MODE, env.AGENTCONTEXT_ENVIRONMENT, env.AGENTCONTEXT_RUNTIME_MODE, env.VITE_RUNTIME_MODE]
    .some(value => value !== undefined && !["development", "test", "mock", "simulated"].includes(value))) {
    throw new QaConfigurationError("QA requires a local development runtime");
  }
  if (Object.keys(env).some(name => externalConfiguration.test(name) && !!env[name])) {
    throw new QaConfigurationError("Remove external provider, database and normal bootstrap configuration from the QA process");
  }
  if (env.AGENTCONTEXT_QA_RUNTIME !== undefined &&
    (!mode || env.AGENTCONTEXT_QA_RUNTIME !== mode)) throw new QaConfigurationError("QA runtime selection is incompatible");
  if (env.AGENTCONTEXT_QA_PROFILE === undefined) return undefined;
  const profile = QaProfileId.safeParse(env.AGENTCONTEXT_QA_PROFILE);
  if (!profile.success) throw new QaConfigurationError("Unknown QA profile. Run pnpm qa:validate for supported profiles");
  return profile.data;
}

export function qaPorts(env: NodeJS.ProcessEnv) {
  function port(value: string | undefined, fallback: number) {
    if (value === undefined) return fallback;
    const parsed = Number(value);
    if (!/^\d{4,5}$/u.test(value) || parsed < 1024 || parsed > 65535) throw new QaConfigurationError("Invalid QA port");
    return parsed;
  }
  const web = port(env.AGENTCONTEXT_QA_WEB_PORT, 5183);
  const api = port(env.AGENTCONTEXT_QA_API_PORT, 3011);
  if (web === api) throw new QaConfigurationError("QA API and web ports must be distinct");
  return { web, api };
}
