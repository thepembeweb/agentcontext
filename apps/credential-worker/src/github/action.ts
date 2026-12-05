import { githubRepositoryCheckArguments, githubRepositoryCheckResult, type GitHubConnection } from "@agentcontext/contracts/github-setup";
import { githubAgentReadId,githubReadCatalogue,githubReadLimits,githubReadVersion } from "@agentcontext/contracts/github-reads";
import { fingerprint, PersistenceError, type MongoCredentialLifecycle, type MongoExecutionTools } from "@agentcontext/adapters-mongodb";
import { ActionIdentityDto, internalId, interruptible, type SecretMaterial, type SecretReader } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";
import { inspectJson,type ModelJson } from "@agentcontext/domain";
import { z } from "zod";
import type { GitHubMaterial } from "./authentication";
import { GitHubFailure, requireCurrent, type VerificationAuthority } from "./transport";
import type { GitHubTokenCache } from "./token-cache";
import type { GitHubVerification } from "./verification";
import type { GitHubRepositoryReads } from "./reads";
import type { IssueInstallationToken } from "./token-cache";

const request = ActionIdentityDto.extend({ connectorId: internalId, arguments: githubRepositoryCheckArguments });
export type GitHubActionRequest = z.input<typeof request>;
export const githubToolReadRequest = ActionIdentityDto.extend({
  connectorId: internalId,tool: z.object({ id: z.string().refine(githubAgentReadId),version: z.literal(githubReadVersion) }).strict(),
  arguments: z.record(z.unknown())
});
export type GitHubToolReadRequest = z.input<typeof githubToolReadRequest>;
export interface GitHubOperationControl {
  deadline: number;
  cancellation?: AbortSignal;
}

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
type GitHubCustody = Pick<Awaited<ReturnType<MongoCredentialLifecycle["active"]>>,
  "reference" | "validUntil" | "originId" | "github"> & { authorityPin: string | undefined };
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
    }, private readonly checkMaterial: (value: SecretMaterial) => GitHubMaterial, private readonly reads?: GitHubRepositoryReads) {}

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

  async executeRead(tools: MongoExecutionTools,input: GitHubToolReadRequest,budget: OperationBudget) {
    const request = githubToolReadRequest.safeParse(input);
    const reads = this.reads;
    if (!reads || !request.success || request.data.organisationId !== this.configuration.organisationId ||
      !githubAgentReadId(request.data.tool.id)) throw new GitHubFailure("authority-denied");
    const { connectorId,tool,arguments: args,...identity } = request.data;
    const id = request.data.tool.id;
    const parsed = githubReadCatalogue[id].args.safeParse(args);
    if (!parsed.success) throw new GitHubFailure("invalid-configuration");
    const source = tools.githubReadAction(this.credentials,connectorId,id,tool.version,parsed.data,this.configuration.configurationPin);
    await this.run(source,identity,connectorId,parsed.data.repositoryId,githubReadCatalogue[id].permission === "contents",budget,
      (material,authority,acquire) => reads.read(id,parsed.data,this.configuration.connection,material,authority,acquire),result => {
        const decision = inspectJson(result,githubReadLimits.resultBytes,{ content: true });
        if (decision !== "allow" && decision !== "instruction-like") throw new GitHubFailure("unsupported-content");
        return result;
      });
    return { effect: "completed" as const,resultRef: "tool:"+identity.receipt.attemptId };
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
    maximumRequests: number = githubReadLimits.providerRequests): Promise<T> {
    const { connection,configurationPin,namespacePin } = this.configuration;
    let cacheKey: string | undefined;
    let invalidate: (() => void) | undefined;
    let unconfirmedIssue = false;
    try {
      const current = async (phase: "resolve" | "issue" | "continue",value?: ModelJson) => {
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
        return token;
      });
      await requireCurrent(authority);
      await this.readCustody(initial,budget,assertCurrent);
      if (publication) await current("continue",publication(result));
      budget.check();
      return result;
    } catch (error) {
      if (!(error instanceof GitHubFailure)) budget.check();
      if (cacheKey && (!(error instanceof GitHubFailure) ||
        ["authority-denied","invalid-credential","installation-suspended","installation-inaccessible","repository-inaccessible","insufficient-permissions"].includes(error.code))) {
        invalidate?.();
      }
      if (error instanceof GitHubFailure) throw error;
      throw new GitHubFailure("authority-denied");
    }
  }
}
