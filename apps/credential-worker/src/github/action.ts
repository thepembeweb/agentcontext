import { githubRepositoryCheckArguments, githubRepositoryCheckResult, type GitHubConnection } from "@agentcontext/contracts/github-setup";
import { githubAgentReadId,githubReadCatalogue,githubReadLimits } from "@agentcontext/contracts/github-reads";
import { fingerprint, PersistenceError, type Attribution,type MongoCredentialLifecycle, type MongoExecutionTools } from "@agentcontext/adapters-mongodb";
import { ActionIdentityDto, internalId, interruptible, type SecretMaterial, type SecretReader } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";
import { inspectJson,type ModelJson } from "@agentcontext/domain";
import { z } from "zod";
import type { GitHubMaterial } from "./authentication";
import { GitHubFailure, requireCurrent, type VerificationAuthority } from "./transport";
import type { GitHubTokenCache } from "./token-cache";
import type { GitHubVerification,InstallationSession } from "./verification";
import type { retainGitHubObservations } from "./acceptance-observation";
import type { GitHubRepositoryReads } from "./reads";
import type { IssueInstallationToken } from "./token-cache";
import { githubToolReadRequest,type GitHubOperationControl,type GitHubToolReadRequest } from "./workload-requests";

const request = ActionIdentityDto.extend({ connectorId: internalId, arguments: githubRepositoryCheckArguments });
export type GitHubActionRequest = z.input<typeof request>;
export { githubToolReadRequest,type GitHubToolReadRequest,type GitHubOperationControl } from "./workload-requests";

export function githubOperationBudget(clock: Clock, control: GitHubOperationControl) {
  const { deadline,cancellation } = control;
  const now = clock.now().getTime();
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(deadline)) throw new GitHubFailure("invalid-configuration");
  const expiry = Math.min(now+githubReadLimits.actionMs,deadline);
  const budget = AbortSignal.timeout(Math.max(0,expiry-now));
  const signal = cancellation ? AbortSignal.any([budget,cancellation]) : budget;
  const failure = () => new GitHubFailure(cancellation?.aborted ? "cancelled" : "timeout");
  const check = () => {
    if (signal.aborted || !(clock.now().getTime() < expiry)) throw failure();
  };
  const remainingMS = () => signal.aborted ? 0 : Math.max(0,expiry-clock.now().getTime());
  return { signal,cancellation,check,remainingMS,deadline: expiry,async run<T>(start: () => Promise<T>): Promise<T> {
    check();
    try {
      const result = await interruptible(start(),signal);
      check();
      return result;
    } catch (error) {
      check();
      throw error;
    }
  } };
}

type OperationBudget = ReturnType<typeof githubOperationBudget>;
type Reader = SecretReader & { close(): void };
type ObserveCustody = {
  remember: ReturnType<typeof retainGitHubObservations>["remember"];
  current(actor: Attribution,connectorId: string,repositoryId: number): Promise<Awaited<ReturnType<MongoCredentialLifecycle["activeGitHub"]>>>;
};
type GitHubCustody = Pick<Awaited<ReturnType<MongoCredentialLifecycle["active"]>>,
  "reference" | "credential" | "validUntil" | "originId" | "github"> & { authorityPin: string | undefined };
export async function withGitHubReader<T>(open: () => Promise<Reader>, budget: OperationBudget, work: (reader: Reader) => Promise<T>) {
  let reader: Reader | undefined;
  try {
    await budget.run(async () => {
      const opened = await open();
      try { budget.check(); }
      catch (error) { opened.close(); throw error; }
      reader = opened;
    });
    return await work(reader!);
  } finally { reader?.close(); }
}

export class GitHubCredentialAction {
  constructor(private readonly clock: Clock, private readonly credentials: MongoCredentialLifecycle,
    private readonly reader: () => Promise<Reader>, private readonly verifier: GitHubVerification,
    private readonly cache: GitHubTokenCache, private readonly configuration: {
      connection: GitHubConnection; organisationId: string; configurationPin: string; namespacePin: string;
    }, private readonly checkMaterial: (value: SecretMaterial) => GitHubMaterial, private readonly reads?: GitHubRepositoryReads,
    private readonly assertDeployment?: () => void,private readonly observation?: ObserveCustody) {}

  async execute(tools: MongoExecutionTools, input: GitHubActionRequest, control: GitHubOperationControl) {
    const parsed = request.safeParse(input);
    if (!parsed.success || parsed.data.organisationId !== this.configuration.organisationId) throw new GitHubFailure("authority-denied");
    const { connectorId,arguments: { repositoryId },...identity } = parsed.data;
    const source = tools.githubCredentialAction(this.credentials,connectorId,repositoryId,this.configuration.configurationPin);
    return this.run(source,identity,connectorId,repositoryId,true,githubOperationBudget(this.clock,control),async (checked,authority,acquire) => {
      await this.verifier.checkRepository(this.configuration.connection,checked,repositoryId,authority,acquire);
      return githubRepositoryCheckResult.parse({ repositoryId,verified: true });
    });
  }

  private readAdmission(tools: MongoExecutionTools,input: GitHubToolReadRequest) {
    const request = githubToolReadRequest.safeParse(input);
    const reads = this.reads;
    if (!reads || !request.success || request.data.organisationId !== this.configuration.organisationId ||
      !githubAgentReadId(request.data.tool.id)) throw new GitHubFailure("authority-denied");
    const { connectorId,tool,arguments: args,...identity } = request.data;
    const id = request.data.tool.id;
    const parsed = githubReadCatalogue[id].args.safeParse(args);
    if (!parsed.success) throw new GitHubFailure("invalid-configuration");
    const repositoryId = parsed.data.repositoryId,contents = githubReadCatalogue[id].permission === "contents";
    const source = tools.githubReadAction(this.credentials,connectorId,id,tool.version,parsed.data,this.configuration.configurationPin);
    return { source,identity,connectorId,repositoryId,contents,reads,id,args:parsed.data };
  }

  async inspectRead(tools:MongoExecutionTools,input:GitHubToolReadRequest,budget:OperationBudget) {
    const { source,identity } = this.readAdmission(tools,input);
    this.assertDeployment?.();
    await budget.run(() => source.current(identity,"inspect",{ signal:budget.signal,remainingMS:budget.remainingMS }));
    this.assertDeployment?.();
  }

  async executeRead(tools: MongoExecutionTools,input: GitHubToolReadRequest,budget: OperationBudget) {
    const { source,identity,connectorId,repositoryId,contents,reads,id,args } = this.readAdmission(tools,input);
    await this.run(source,identity,connectorId,repositoryId,contents,budget,
      (material,authority,acquire) => reads.read(id,args,this.configuration.connection,material,authority,acquire),result => {
        const decision = inspectJson(result,githubReadLimits.resultBytes,{ content: true });
        if (decision !== "allow" && decision !== "instruction-like") throw new GitHubFailure("unsupported-content");
        return result;
      },githubReadLimits.providerRequests,(custody,installation) => this.retainObservation(identity,connectorId,repositoryId,contents,custody,installation));
    return { effect: "completed" as const,resultRef: "tool:"+identity.receipt.attemptId };
  }

  private retainObservation(actor: Attribution & { receipt: { attemptId: string } },connectorId: string,repositoryId: number,contents: boolean,
    baseline: GitHubCustody,installation: InstallationSession | undefined) {
    const observation = this.observation, github = baseline.github;
    const { connection } = this.configuration;
    const expiresAt = installation?.validUntil ?? baseline.credential.expiresAt;
    if (!observation || !github || expiresAt === null || (connection.authentication === "github-installation" && !installation)) return;
    const { organisationId,workspaceId,principalId,sessionId } = actor;
    const current = async () => {
      const active = await observation.current({ organisationId,workspaceId,principalId,sessionId },connectorId,repositoryId)
        .catch((error:unknown) => {
          if (error instanceof PersistenceError && error.code === "not_found") throw new GitHubFailure("authority-denied");
          throw error;
        });
      if (fingerprint(active.reference) !== fingerprint(baseline.reference) || fingerprint(active.github) !== fingerprint(github))
        throw new GitHubFailure("authority-denied");
      return active;
    };
    observation.remember({
      original: { connectorId,workspaceId,repositoryId,accountId:connection.accountId,baselineAttemptId:actor.receipt.attemptId,
        materialDigest:fingerprint([baseline.reference,github.proof,installation?.token ?? null]),
        authentication:connection.authentication,identityId:connection.authentication === "github-installation" ? connection.installationId : connection.userId,
        partition:contents ? "contents" : "metadata",observedAt:this.clock.now().getTime(),expiresAt },
      current: async () => { await current(); },
      token: async signal => {
        const active = await current();
        const material = await this.readCustody(active,githubOperationBudget(this.clock,{
          deadline:this.clock.now().getTime()+githubReadLimits.actionMs,cancellation:signal
        })).catch(() => { throw new GitHubFailure("unavailable"); });
        if (installation && material.authentication === "github-installation") return installation.token;
        if (!installation && material.authentication === "github-fine-grained-token") return material.token;
        throw new GitHubFailure("authority-denied");
      }
    });
  }

  async readCustody(initial: Pick<GitHubCustody,"reference" | "github">,budget: OperationBudget,fence?: () => Promise<void>) {
    const { connection,namespacePin } = this.configuration;
    try {
      const github = initial.github;
      if (!github || github.namespacePin !== namespacePin) throw new GitHubFailure("authority-denied");
      return await withGitHubReader(this.reader,budget,async reader => {
        await fence?.();
        const material = await budget.run(() => reader.readExact(initial.reference,connection.authentication,budget.signal));
        this.credentials.assertGitHubMaterial(initial.reference,github.proof,material);
        const checked = this.checkMaterial(material);
        await fence?.();
        return checked;
      });
    } catch {
      budget.check();
      throw new GitHubFailure("authority-denied");
    }
  }

  async run<T,I extends { organisationId: string; workspaceId: string }>(source: {
    current(identity: I,phase: "resolve" | "issue" | "continue",
      budget?: Parameters<ReturnType<MongoExecutionTools["githubReadAction"]>["current"]>[2],publication?: ModelJson): Promise<GitHubCustody>;
  },identity: I,
    connectorId: string,repositoryId: number,contents: boolean,budget: OperationBudget,
    read: (checked: GitHubMaterial,authority: VerificationAuthority,acquire: (issue: IssueInstallationToken) =>
      Promise<import("./verification").InstallationSession>) => Promise<T>,publication?: (value: T) => ModelJson,
    maximumRequests: number = githubReadLimits.providerRequests,
    retain?: (custody: GitHubCustody,installation: InstallationSession | undefined) => void): Promise<T> {
    const { connection,configurationPin,namespacePin } = this.configuration;
    let cacheKey: string | undefined;
    let invalidate: (() => void) | undefined;
    let unconfirmedIssue = false;
    try {
      const current = async (phase: "resolve" | "issue" | "continue",value?: ModelJson) => {
        this.assertDeployment?.();
        budget.check();
        const row = await interruptible(source.current(identity,phase,{
          signal: budget.signal,remainingMS: budget.remainingMS,
          ...(phase === "issue" && { onCommitDispatch: () => { unconfirmedIssue = true; } })
        },value),budget.signal).catch((error: unknown) => {
          if (phase === "issue" && (error instanceof PersistenceError && error.code === "unknown_outcome" ||
            unconfirmedIssue && budget.remainingMS() <= 0)) throw new GitHubFailure("unknown-issue");
          throw error;
        });
        if (phase === "issue") unconfirmedIssue = false;
        this.assertDeployment?.();
        budget.check();
        if (!row.authorityPin || !row.github || row.github.namespacePin !== namespacePin || !Number.isSafeInteger(row.validUntil) ||
          !(this.clock.now().getTime() < row.validUntil)) throw new GitHubFailure("authority-denied");
        return { ...row, github: row.github,authorityPin: row.authorityPin };
      };
      const initial = await current("resolve");
      const admitted = initial.authorityPin;
      if (connection.authentication === "github-installation") {
        cacheKey = fingerprint([namespacePin,identity.organisationId,identity.workspaceId,connectorId,initial.originId,
          configurationPin,initial.reference.versionId,connection.installationId,connection.accountId,admitted,
          [repositoryId],{ ...(contents && { contents: "read" }),metadata: "read" }]);
        invalidate = this.cache.invalidator(cacheKey);
      }
      const assertCurrent = async () => {
        if ((await current("continue")).authorityPin !== admitted) throw new GitHubFailure("authority-denied");
      };
      await this.readCustody(initial,budget);
      if ((await current("issue")).authorityPin !== admitted) throw new GitHubFailure("authority-denied");
      let requests = 0;
      const authority: VerificationAuthority = { signal: budget.signal,
        ...(budget.cancellation && { cancellation: budget.cancellation }),assertCurrent,beforeDispatch() {
          budget.check();
          if (++requests > maximumRequests) throw new GitHubFailure("response-limit");
        } };
      const checked = await this.readCustody(initial,budget,assertCurrent);
      const partition = fingerprint([namespacePin,identity.organisationId,connectorId,connection.accountId]);
      let installation: InstallationSession | undefined;
      const result = await read(checked,authority,async issue => {
        if (!cacheKey) throw new GitHubFailure("authority-denied");
        await requireCurrent(authority);
        budget.check();
        const acquisition = this.cache.acquire(cacheKey,partition,budget.signal,issue);
        invalidate = this.cache.invalidator(cacheKey);
        const token = await acquisition.catch(error => {
          if (error instanceof GitHubFailure && error.code === "unknown-issuance") throw error;
          budget.check();
          throw error;
        });
        await requireCurrent(authority);
        installation = token;
        return token;
      });
      await requireCurrent(authority);
      await this.readCustody(initial,budget,assertCurrent);
      if (publication) await current("continue",publication(result));
      budget.check();
      retain?.(initial,installation);
      return result;
    } catch (error) {
      if (!(error instanceof GitHubFailure)) budget.check();
      if (cacheKey && (!(error instanceof GitHubFailure) ||
        ["authority-denied","invalid-credential","installation-suspended","installation-inaccessible","repository-inaccessible","insufficient-permissions"].includes(error.code))) {
        invalidate?.();
      }
      if (error instanceof GitHubFailure) throw error;
      if (error instanceof PersistenceError && ["network","timeout","unavailable","transient"].includes(error.code)) {
        throw new GitHubFailure("unavailable");
      }
      throw new GitHubFailure("authority-denied");
    }
  }
}
