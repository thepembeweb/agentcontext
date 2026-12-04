import { createHash, createHmac, createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { MongoCredentialLifecycle, fingerprint, type Attribution, type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { MongoGitHubSetup } from "@agentcontext/adapters-mongodb/github-onboarding";
import { credentialActor, type credentialSessionProof } from "../session";
import { githubCallback, githubConnection, githubPage, githubSetupVersion, type GitHubConnection } from "@agentcontext/contracts/github-setup";
import { digest, internalId, SecretFailure, validateMaterial } from "@agentcontext/credential-management";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import { z } from "zod";
import { credentialPermission } from "../permission";
import { composeStorage } from "../provider";
import { validateConnection, type GitHubMaterial } from "./authentication";
import { GitHubVerification, type GitHubVerificationAccess } from "./verification";
import type { GitHubFetch } from "./transport";

const trust = z.object({ organisationId: internalId, configurationId: internalId, connection: githubConnection,
  workspaceId: internalId.nullable(), ownerId: internalId.nullable(), signingKeySha256: digest.nullable() }).strict().refine(c =>
  c.connection.authentication === "github-installation" ? c.workspaceId === null && c.ownerId === null && c.signingKeySha256 !== null :
    c.workspaceId !== null && c.ownerId !== null && c.signingKeySha256 === null);
type Version = z.infer<typeof githubSetupVersion>;
function inputOf<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new SecretFailure("invalid-request");
  return result.data;
}
const keyOf = ({ id,setupRevision,accessRevision }: Version) => ({ id,setupRevision,accessRevision });

/** Construct inside the authenticated credential workload from deployment configuration.
 * The caller supplies an authenticated attribution. Every method reloads and fences its durable session. */
export async function composeGitHubOnboarding(runtime: MongoInfrastructure, clock: Clock, ids: IdGenerator, env: NodeJS.ProcessEnv,
  configuration: z.input<typeof trust>, readApprovedKey: () => Promise<string>, send: GitHubFetch) {
  const config = trust.safeParse(configuration);
  if (!config.success || !env.CREDENTIAL_RECEIPT_KEY?.match(/^[a-f0-9]{64}$/u)) throw new SecretFailure("invalid-configuration");
  const trusted = config.data, receipt = Buffer.from(env.CREDENTIAL_RECEIPT_KEY,"hex");
  const storage = await composeStorage(runtime,env,clock,receipt);
  const providerIdentity = storage.provider === "mongodb" ? [storage.provider,env.SECRET_DEPLOYMENT_ID] :
    [storage.provider,env.CREDENTIAL_PROVIDER_MODE,env.CREDENTIAL_REGION,env.CREDENTIAL_AWS_ACCOUNT,env.CREDENTIAL_NAMESPACE,env.CREDENTIAL_KMS_KEY];
  const configurationPin = createHmac("sha256",receipt).update(fingerprint(["github-setup-v1",trusted,providerIdentity])).digest("hex");
  const permission = credentialPermission(clock);
  const repo = new MongoGitHubSetup(runtime,permission,clock,ids,storage.provider,{ ...trusted,configurationPin });
  const lifecycle = new MongoCredentialLifecycle(runtime,clock,ids,permission,receipt,storage.provider,storage.loadVault);
  const verifier = new GitHubVerification(send,clock);
  function checked(connection: GitHubConnection, raw: unknown): GitHubMaterial {
    const material = validateMaterial(raw);
    if (material.authentication !== "github-installation" && material.authentication !== "github-fine-grained-token") throw new SecretFailure("invalid-request");
    const { material: valid } = validateConnection(connection,material);
    if (valid.authentication === "github-installation") {
      try {
        const publicKey = createPublicKey(createPrivateKey(valid.privateKey));
        const actual = createHash("sha256").update(publicKey.export({ type: "spki",format: "der" })).digest("hex");
        if (actual !== trusted.signingKeySha256 || publicKey.asymmetricKeyType !== "rsa" ||
          (publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error();
      } catch { throw new SecretFailure("invalid-request"); }
    }
    return valid;
  }

  type Context = Awaited<ReturnType<typeof repo.admit>>;
  async function verifyWith<T>(who: Attribution, key: Version, intent: Context["intent"],
    work: (context: Context, material: GitHubMaterial, access: GitHubVerificationAccess) => Promise<T>) {
    const context = await repo.admit(who,key,intent);
    const { row } = context;
    const scope = intent.operation === "bind-installation" ? { operation: intent.operation } :
      intent.operation === "verify-repositories" ? { operation: intent.operation, repositoryIds: row.data.selected } : intent;
    const requestDigest = fingerprint({ ...scope, connection: row.connection });
    const reader = await storage.reader();
    try {
      await repo.assertCurrent(context);
      const material = checked(row.connection,await reader.readExact(row.ref,row.connection.authentication));
      repo.checkMaterial(context,receipt,material);
      await repo.assertCurrent(context);
      return await work(context,material,{ assertCurrent: async request => {
        if (fingerprint(request) !== requestDigest) throw new SecretFailure("conflict");
        await repo.assertCurrent(context);
      } });
    } finally { reader.close(); }
  }

  const operations = {
    create: repo.create.bind(repo), status: repo.status.bind(repo), select: repo.select.bind(repo),
    async submit(actor: Attribution, version: Version, submitted?: unknown) {
      const who = { ...actor }, key = inputOf(githubSetupVersion,version);
      const supplied = submitted === undefined ? undefined : validateMaterial(submitted);
      const row = await repo.submission(who,key);
      let material: GitHubMaterial;
      if (trusted.connection.authentication === "github-installation") {
        if (supplied !== undefined) throw new SecretFailure("invalid-request");
        const privateKey = await readApprovedKey().catch(() => { throw new SecretFailure("unavailable"); });
        material = checked(trusted.connection,{ authentication: trusted.connection.authentication,privateKey });
      } else material = checked(trusted.connection,supplied);
      if (row.data.progress !== "awaiting_material") return repo.confirmSubmission(who,row,receipt,material);
      const writer = await storage.writer();
      try {
        const inspector = storage.inspector();
        try {
          if (await lifecycle.prepareGitHubSetup(who,row,material,writer,inspector) !== "stored") throw new SecretFailure("unknown-outcome");
        } finally { inspector.close(); }
      } finally { writer.close(); }
      return repo.finishStorage(who,key);
    },
    async reconcile(actor: Attribution, version: Version) {
      const who = { ...actor }, key = inputOf(githubSetupVersion,version), row = await repo.load(who,key,"material");
      if (!await repo.hasAdmission(who,key)) return row.data;
      await storage.loadVault?.();
      const inspector = storage.inspector();
      try {
        const state = await lifecycle.reconcileGitHubSetup(who,row,inspector);
        if (state === "stored") return repo.finishStorage(who,key);
        await repo.load(who,key,"material");
        return row.data;
      } finally { inspector.close(); }
    },
    async beginCallback(actor: Attribution, version: Version) {
      const state = randomBytes(32).toString("hex");
      const status = await repo.issueCallback({ ...actor },inputOf(githubSetupVersion,version),fingerprint(state));
      return { state,status };
    },
    async acceptCallback(actor: Attribution, raw: z.input<typeof githubCallback>) {
      const who = { ...actor }, input = inputOf(githubCallback,raw);
      const status = await repo.callbackStatus(who,input);
      if (status.installationId !== null) return status;
      return verifyWith(who,keyOf(status),{ operation: "bind-installation", claim: input },async (context,material,access) => {
        await verifier.confirmInstallation(context.row.connection,material,access);
        return repo.consumeCallback(context);
      });
    },
    async discover(actor: Attribution, version: Version, requestedPage: number) {
      const who = { ...actor }, key = inputOf(githubSetupVersion,version), page = inputOf(githubPage,requestedPage);
      return verifyWith(who,key,{ operation: "discover-repositories", page },async (context,material,access) => {
        const result = await verifier.discoverRepositories(context.row.connection,material,page,access);
        await repo.recordDiscovery(context);
        return result;
      });
    },
    async verify(actor: Attribution, version: Version) {
      const who = { ...actor }, key = inputOf(githubSetupVersion,version);
      return verifyWith(who,key,{ operation: "verify-repositories" },async (context,material,access) => {
        const targets = await verifier.verifyRepositories(context.row.connection,material,context.row.data.selected,access);
        return repo.recordVerification(context,targets);
      });
    },
    abandon(actor: Attribution, version: Version) { return repo.abandon({ ...actor },inputOf(githubSetupVersion,version)); },
    async retire(actor: Attribution, version: Version) {
      const who = { ...actor }, key = inputOf(githubSetupVersion,version), row = await repo.load(who,key,"retire");
      const inspector = storage.inspector(), retirement = storage.retirement();
      try {
        await lifecycle.recoverDisabledGitHubSetup(who,row,"reconcile",inspector,retirement);
        return (await lifecycle.recoverDisabledGitHubSetup(who,row,"cleanup",inspector,retirement)).status;
      } finally { inspector.close(); retirement.close(); }
    }
  };
  return async (proof: z.input<typeof credentialSessionProof>) => {
    const actor = await credentialActor(runtime,clock,trusted.organisationId,trusted.workspaceId ?? trusted.organisationId,proof);
    return {
      create: operations.create.bind(null,actor), status: operations.status.bind(null,actor), select: operations.select.bind(null,actor),
      submit: operations.submit.bind(null,actor), reconcile: operations.reconcile.bind(null,actor),
      beginCallback: operations.beginCallback.bind(null,actor), acceptCallback: operations.acceptCallback.bind(null,actor),
      discover: operations.discover.bind(null,actor), verify: operations.verify.bind(null,actor),
      coverage: (version: Version) => repo.coverage(actor,inputOf(githubSetupVersion,version)),
      abandon: operations.abandon.bind(null,actor), retire: operations.retire.bind(null,actor)
    };
  };
}
