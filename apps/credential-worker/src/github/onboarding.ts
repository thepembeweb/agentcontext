import { createHash, createHmac, createPrivateKey, createPublicKey, randomBytes, sign, type KeyObject } from "node:crypto";
import { MongoCredentialLifecycle, PersistenceError, fingerprint, type Attribution, type ExecutionAuthority,type MongoExecutionTools, type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { MongoGitHubSetup } from "@agentcontext/adapters-mongodb/github-onboarding";
import { credentialActor, credentialReadActor, type credentialSessionProof } from "../session";
import { githubCallback, githubConnection, githubCredentialCandidate, githubCredentialRotation, githubInstallationRelease, githubPage,
  githubSetupVersion, githubSelection, githubWorkspaceEnrollment, githubWorkspaceScope, type GitHubConnection } from "@agentcontext/contracts/github-setup";
import { digest, internalId, SecretFailure, validateMaterial } from "@agentcontext/credential-management";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import { z } from "zod";
import { credentialPermission } from "../permission";
import { composeStorage } from "../provider";
import { validateConnection, type GitHubMaterial } from "./authentication";
import { GitHubVerification, type GitHubVerificationAccess } from "./verification";
import { GitHubFailure, type GitHubFetch } from "./transport";
import { GitHubCredentialAction, githubOperationBudget, withGitHubReader, type GitHubActionRequest, type GitHubOperationControl } from "./action";
import { GitHubRepositoryReads } from "./reads";
import { githubToolAccess } from "./tool-access";
import { githubSourceAccess } from "./source-access";
import type { retainGitHubObservations } from "./acceptance-observation";
import { GitHubTokenCache, githubTokenCacheLimits } from "./token-cache";
export { GitHubFailure } from "./transport";
export type { GitHubActionRequest, GitHubOperationControl } from "./action";

const trust = z.object({ organisationId: internalId, configurationId: internalId, connection: githubConnection,
  workspaceId: internalId.nullable(), ownerId: internalId.nullable(), signingKeySha256: digest.nullable() }).strict().refine(c =>
  c.connection.authentication === "github-installation" ? c.workspaceId === null && c.ownerId === null && c.signingKeySha256 !== null :
    c.workspaceId !== null && c.ownerId !== null && c.signingKeySha256 === null);
type Version = z.infer<typeof githubSetupVersion>;

export interface ControlledGitHubWorkload {
  repositoryIds: readonly number[];
  workspaceIds: readonly string[];
  sourceSigningKey: KeyObject;
  evidenceSigningKey: KeyObject;
  storageTransport?: NonNullable<Parameters<typeof composeStorage>[4]>;
  observation?: ReturnType<typeof retainGitHubObservations>;
  assertCurrent(): void;
  reserveGitHub(): void;
}

export const githubWorkloadEnrollment = trust;
type Candidate = z.input<typeof githubCredentialCandidate>;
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
  return (await composeGitHubCredentialWorkload(runtime,clock,ids,env,configuration,readApprovedKey,send)).authenticate;
}

/** Protected composition for an authenticated management caller or a trusted durable execution worker. */
export async function composeGitHubCredentialWorkload(runtime: MongoInfrastructure, clock: Clock, ids: IdGenerator, env: NodeJS.ProcessEnv,
  configuration: z.input<typeof trust>, readApprovedKey: () => Promise<string>, send: GitHubFetch, executionAuthority?: ExecutionAuthority,
  reservePhysicalRequest?: () => void, controlled?: ControlledGitHubWorkload) {
  const config = trust.safeParse(configuration);
  if (!config.success || !env.CREDENTIAL_RECEIPT_KEY?.match(/^[a-f0-9]{64}$/u)) throw new SecretFailure("invalid-configuration");
  const trusted = config.data, receipt = Buffer.from(env.CREDENTIAL_RECEIPT_KEY,"hex");
  const fixtureMode = env.CREDENTIAL_PROVIDER_MODE === "local-test" && !controlled;
  const assertWorkload = () => {
    if (controlled) controlled.assertCurrent();
    else if (!fixtureMode) throw new GitHubFailure("authority-denied");
  };
  const allowedRepository = (id: number) => !controlled || controlled.repositoryIds.includes(id);
  const assertRepositories = (ids: readonly number[]) => {
    if (ids.some(id => !allowedRepository(id))) throw new GitHubFailure("authority-denied");
  };
  const assertWorkspace = (workspaceId: string) => {
    if (controlled && !controlled.workspaceIds.includes(workspaceId)) throw new GitHubFailure("authority-denied");
  };
  if (controlled && env.CREDENTIAL_PROVIDER_MODE === "live" && env.SECRET_MANAGEMENT_PROVIDER === "aws-secrets-manager" &&
      !controlled.storageTransport) throw new SecretFailure("invalid-configuration");
  const storage = await composeStorage(runtime,env,clock,receipt,controlled?.storageTransport);
  const providerIdentity = storage.provider === "mongodb" ? [storage.provider,env.SECRET_DEPLOYMENT_ID] :
    [storage.provider,env.CREDENTIAL_PROVIDER_MODE,env.CREDENTIAL_REGION,env.CREDENTIAL_AWS_ACCOUNT,env.CREDENTIAL_NAMESPACE,env.CREDENTIAL_KMS_KEY];
  const configurationPin = createHmac("sha256",receipt).update(fingerprint(["github-setup-v1",trusted,providerIdentity])).digest("hex");
  const namespacePin = createHmac("sha256",receipt).update(fingerprint(["github-authority-v1",providerIdentity,env.SECRET_DEPLOYMENT_ID ?? env.CREDENTIAL_NAMESPACE ?? null,
    trusted.configurationId,trusted.organisationId,trusted.workspaceId,trusted.ownerId,trusted.connection])).digest("hex");
  const permission = credentialPermission(clock);
  const repo = new MongoGitHubSetup(runtime,permission,clock,ids,storage.provider,{ ...trusted,configurationPin,namespacePin },
    controlled ? assertWorkload : undefined);
  const lifecycle = new MongoCredentialLifecycle(runtime,clock,ids,permission,receipt,storage.provider,storage.loadVault);
  const reserve = () => {
    assertWorkload();
    if (controlled) controlled.reserveGitHub();
    else reservePhysicalRequest?.();
  };
  const verifier = new GitHubVerification(send,clock,reserve,controlled?.repositoryIds);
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
  const reads = new GitHubRepositoryReads(send,clock,verifier,reserve);
  const action = new GitHubCredentialAction(clock,lifecycle,storage.reader,verifier,new GitHubTokenCache(clock,githubTokenCacheLimits(env)),
    { ...trusted,configurationPin,namespacePin },material => checked(trusted.connection,material),reads,
    controlled ? assertWorkload : undefined,
    controlled?.observation && executionAuthority ? {
      remember: controlled.observation.remember,
      current: (actor,connectorId,repositoryId) => runtime.transaction("github-observation-custody",tx =>
        lifecycle.activeGitHub(actor,connectorId,repositoryId,configurationPin,tx))
    } : undefined);
  const workspaceActor = (actor: Attribution, workspaceId: string) => ({ ...actor,workspaceId });
  const probe = (actor: Attribution, raw: Candidate, options?: Parameters<MongoGitHubSetup["candidate"]>[2]) => {
    const input = inputOf(githubCredentialCandidate,raw);
    assertWorkspace(input.workspaceId);
    const who = workspaceActor(actor,input.workspaceId);
    return repo.candidate(who,input,options).then(candidate => {
      if (!options?.retiring) assertRepositories(candidate.targets.map(target => Number(target.providerResourceId)));
      return { who,input,...candidate };
    });
  };
  const recover = <T>(call: () => Promise<T>) => call().catch(error => {
    if (error instanceof PersistenceError && error.code === "unknown_outcome") return call();
    throw error;
  });

  type Context = Awaited<ReturnType<typeof repo.admit>>;
  async function verifyWith<T>(who: Attribution, key: Version, intent: Context["intent"],
    work: (context: Context, material: GitHubMaterial, access: GitHubVerificationAccess) => Promise<T>) {
    assertWorkload();
    const context = await repo.admit(who,key,intent);
    const { row } = context;
    if (intent.operation === "verify-repositories") assertRepositories(row.data.selected);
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
        assertWorkload();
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
  const authenticate = async (proof: z.input<typeof credentialSessionProof>) => {
    assertWorkload();
    const actor = await credentialActor(runtime,clock,trusted.organisationId,trusted.workspaceId ?? trusted.organisationId,proof);
    return {
      inspectManagement: repo.inspectManagement.bind(repo,actor),
      initialManagementCandidate: repo.initialManagementCandidate.bind(repo,actor),
      prepareReplacement: repo.prepareReplacement.bind(repo,actor),
      create: operations.create.bind(null,actor), status: operations.status.bind(null,actor),
      async select(raw: Parameters<typeof repo.select>[1]) {
        const input = inputOf(githubSelection,raw);
        assertRepositories(input.repositoryIds);
        return operations.select(actor,input);
      },
      submit: operations.submit.bind(null,actor), reconcile: operations.reconcile.bind(null,actor),
      beginCallback: operations.beginCallback.bind(null,actor), acceptCallback: operations.acceptCallback.bind(null,actor),
      discover: operations.discover.bind(null,actor), verify: operations.verify.bind(null,actor),
      coverage: (version: Version) => repo.coverage(actor,inputOf(githubSetupVersion,version)),
      abandon: operations.abandon.bind(null,actor), retire: operations.retire.bind(null,actor),
      enrollWorkspace(raw: z.input<typeof githubWorkspaceEnrollment>) {
        const input = inputOf(githubWorkspaceEnrollment,raw);
        assertWorkspace(input.workspaceId);
        assertRepositories(input.repositoryIds);
        return repo.enrollWorkspace(actor,input);
      },
      restrictWorkspace(raw: z.input<typeof githubWorkspaceScope>) {
        const input = inputOf(githubWorkspaceScope,raw);
        assertWorkspace(input.workspaceId);
        assertRepositories(input.repositoryIds);
        return repo.restrictWorkspace(actor,input);
      },
      releaseManagedInstallation: (raw: z.input<typeof githubInstallationRelease>) =>
        repo.releaseManagedInstallation(actor,inputOf(githubInstallationRelease,raw)),
      async verifyCandidate(raw: Candidate, control: GitHubOperationControl) {
        assertWorkload();
        const budget = githubOperationBudget(clock,control);
        budget.check();
        const { who,input,binding,pin,targets,expectedProof } = await probe(actor,raw,{ budget });
        const repositoryIds = targets.map(target => Number(target.providerResourceId)).sort((a,b) => a-b);
        const observation = fingerprint({ operation: "verify-repositories",connection: trusted.connection,repositoryIds });
        return withGitHubReader(storage.reader,budget,reader =>
          lifecycle.verify(who,binding,input.operationId,{
            readExact: (ref,authentication,signal) => budget.run(() => reader.readExact(ref,authentication,signal))
          },{
            async verify(challenge,material,assertCurrent) {
              const evidence = await verifier.verifyRepositories(trusted.connection,checked(trusted.connection,material),repositoryIds,{
                signal: budget.signal, assertCurrent: async request => {
                  if (fingerprint(request) !== observation) throw new GitHubFailure("authority-denied");
                  await budget.run(assertCurrent);
                }
              });
              return { challenge,scope: binding.workspaceId === null ? "installation" : "workspace",targets: evidence };
            }
          },{ budget,github: { pin,targets,...(expectedProof !== undefined && { expectedProof }) } }));
      },
      async activateCandidate(raw: Candidate, control: GitHubOperationControl = { deadline: clock.now().getTime()+30_000 }) {
        assertWorkload();
        const budget = githubOperationBudget(clock,control);
        budget.check();
        const { who,input,binding,pin } = await probe(actor,raw,{ budget });
        await recover(() => lifecycle.activate(who,binding,input.operationId,{ githubPin: pin,budget }));
      },
      async submitRotation(raw: z.input<typeof githubCredentialRotation>, submitted?: unknown) {
        assertWorkload();
        const { expectedRevision,expiresAt,...requested } = inputOf(githubCredentialRotation,raw);
        const { who,input,binding,initialOperation } = await probe(actor,requested);
        const managed = binding.workspaceId === null;
        if (input.operationId === initialOperation || managed !== (expiresAt === null) || (managed && submitted !== undefined)) {
          throw new SecretFailure("invalid-request");
        }
        const material = checked(trusted.connection,managed
          ? { authentication: "github-installation",privateKey: await readApprovedKey().catch(() => { throw new SecretFailure("unavailable"); }) }
          : submitted);
        const writer = await storage.writer();
        try {
          const inspector = storage.inspector();
          try { return await lifecycle.submit(who,binding,{ connectorId: binding.connectorId,operationId: input.operationId,
            expectedRevision,expiresAt },material,writer,inspector); }
          finally { inspector.close(); }
        } finally { writer.close(); }
      },
      async reconcileCandidate(raw: Candidate) {
        const { who,input,binding } = await probe(actor,raw,{ retiring: true });
        const inspector = storage.inspector();
        try { return await lifecycle.reconcile(who,binding,input.operationId,inspector); }
        finally { inspector.close(); }
      },
      async revokeCredential(raw: Candidate, expectedRevision: number) {
        const { who,input,binding,initialOperation } = await probe(actor,raw,{ retiring: true });
        try { await recover(() => lifecycle.revoke(who,binding,expectedRevision,input.operationId)); }
        catch (error) {
          if (!(error instanceof PersistenceError) || error.code !== "conflict") throw error;
          const old = await lifecycle.inspect(who,binding,initialOperation);
          if (old.revokedAt === null || old.revision !== expectedRevision+1) throw error;
        }
      },
      async cleanupCredential(raw: Candidate, expectedRevision: number) {
        const { who,binding } = await probe(actor,raw,{ retiring: true });
        const retirement = storage.retirement();
        try { await lifecycle.cleanup(who,binding,expectedRevision,retirement); }
        finally { retirement.close(); }
      },
      async retireVersion(raw: Candidate, expectedRevision: number) {
        const { who,input,binding } = await probe(actor,raw,{ retiring: true });
        const retirement = storage.retirement();
        try { return await lifecycle.retireGitHubVersion(who,binding,input.operationId,expectedRevision,retirement); }
        finally { retirement.close(); }
      }
    };
  };
  const enabled = fixtureMode || !!controlled;
  const evidenceKeys = controlled ? { privateKey: controlled.evidenceSigningKey,publicKey: createPublicKey(controlled.evidenceSigningKey) } :
    githubSigningKeys(receipt,configurationPin,"github-evidence-signing-v1");
  const tools = enabled && executionAuthority
    ? githubToolAccess(runtime,clock,ids,trusted.organisationId,lifecycle,configurationPin,executionAuthority,action,evidenceKeys) : undefined;
  const sources = enabled ? githubSourceAccess(runtime,clock,ids,trusted.organisationId,trusted.connection,configurationPin,lifecycle,action,reads,
    sourceSigner(controlled?.sourceSigningKey ?? githubSigningKeys(receipt,configurationPin,"github-source-signing-v1").privateKey),
    allowedRepository,controlled ? assertWorkload : undefined) : undefined;
  return { authenticate, fixtureManagementEnabled: fixtureMode, controlledManagementEnabled: !!controlled, async managementRead(proof: { sessionToken: string }) {
    assertWorkload();
    const actor = await credentialReadActor(runtime,clock,trusted.organisationId,trusted.workspaceId ?? trusted.organisationId,proof);
    if (trusted.ownerId !== null && trusted.ownerId !== actor.principalId) throw new SecretFailure("access-denied");
    return { list: repo.listManagement.bind(repo,actor), inspect: repo.inspectManagement.bind(repo,actor) };
  }, async managementWrite(proof: z.input<typeof credentialSessionProof>) {
    const actor = await credentialActor(runtime,clock,trusted.organisationId,trusted.workspaceId ?? trusted.organisationId,proof);
    if (trusted.ownerId !== null && trusted.ownerId !== actor.principalId) throw new SecretFailure("access-denied");
    return authenticate(proof);
  },tools,sources, execute(tools: MongoExecutionTools, input: GitHubActionRequest, control: GitHubOperationControl) {
    assertWorkload();
    assertRepositories([input.arguments.repositoryId]);
    return action.execute(tools,input,control);
  } };
}

function githubSigningKeys(receiptKey: Buffer,configurationPin: string,purpose: "github-source-signing-v1" | "github-evidence-signing-v1") {
  const seed = createHmac("sha256",receiptKey).update(fingerprint([purpose,configurationPin])).digest();
  // RFC 8410 PKCS#8 encoding of a 32-byte Ed25519 private seed.
  const prefix = Buffer.from("302e020100300506032b657004220420","hex");
  const privateKey = createPrivateKey({ key: Buffer.concat([prefix,seed]),format: "der",type: "pkcs8" });
  return { privateKey,publicKey: createPublicKey(privateKey) };
}

function sourceSigner(privateKey: KeyObject) {
  const verificationKey = createPublicKey(privateKey).export({ format: "der",type: "spki" }).toString("base64url");
  return { verificationKey, sign: (value: Uint8Array) => sign(null,value,privateKey).toString("base64url") };
}
