import { githubRepositoryCheckArguments, githubRepositoryCheckResult, type GitHubConnection } from "@agentcontext/contracts/github-setup";
import { fingerprint, PersistenceError, type MongoCredentialLifecycle, type MongoExecutionTools } from "@agentcontext/adapters-mongodb";
import { ActionIdentityDto, internalId, interruptible, type SecretMaterial, type SecretReader } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";
import { z } from "zod";
import type { GitHubMaterial } from "./authentication";
import { GitHubFailure, requireCurrent, type VerificationAuthority } from "./transport";
import type { GitHubTokenCache } from "./token-cache";
import type { GitHubVerification } from "./verification";

const request = ActionIdentityDto.extend({ connectorId: internalId, arguments: githubRepositoryCheckArguments });
export type GitHubActionRequest = z.input<typeof request>;
export interface GitHubOperationControl {
  deadline: number;
  cancellation?: AbortSignal;
}

export function githubOperationBudget(clock: Clock, control: GitHubOperationControl) {
  const { deadline,cancellation } = control;
  const now = clock.now().getTime();
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(deadline)) throw new GitHubFailure("invalid-configuration");
  const expiry = Math.min(now+30_000,deadline);
  const budget = AbortSignal.timeout(Math.max(0,expiry-now));
  const signal = cancellation ? AbortSignal.any([budget,cancellation]) : budget;
  const failure = () => new GitHubFailure(cancellation?.aborted ? "cancelled" : "timeout");
  const check = () => {
    if (signal.aborted || !(clock.now().getTime() < expiry)) throw failure();
  };
  const remainingMS = () => signal.aborted ? 0 : Math.max(0,expiry-clock.now().getTime());
  return { signal,cancellation,check,remainingMS,async run<T>(start: () => Promise<T>): Promise<T> {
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
    }, private readonly checkMaterial: (value: SecretMaterial) => GitHubMaterial) {}

  async execute(tools: MongoExecutionTools, input: GitHubActionRequest, control: GitHubOperationControl) {
    const parsed = request.safeParse(input);
    if (!parsed.success || parsed.data.organisationId !== this.configuration.organisationId) throw new GitHubFailure("authority-denied");
    const { connectorId,arguments: { repositoryId },...identity } = parsed.data;
    const { connection,configurationPin,namespacePin } = this.configuration;
    const budget = githubOperationBudget(this.clock,control);
    const source = tools.githubCredentialAction(this.credentials,connectorId,repositoryId,configurationPin);
    let cacheKey: string | undefined;
    let invalidate: (() => void) | undefined;
    let unconfirmedIssue = false;
    try {
      const current = async (phase: "resolve" | "issue" | "continue") => {
        budget.check();
        const row = await interruptible(source.current(identity,phase,{
          signal: budget.signal,remainingMS: budget.remainingMS,
          ...(phase === "issue" && { onCommitDispatch: () => { unconfirmedIssue = true; } })
        }),budget.signal).catch((error: unknown) => {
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
          [repositoryId],{ contents: "read",metadata: "read" }]);
        invalidate = this.cache.invalidator(cacheKey);
      }
      const assertCurrent = async () => {
        if ((await current("continue")).authorityPin !== admitted) throw new GitHubFailure("authority-denied");
      };
      const readCustody = async (fence?: () => Promise<void>) => {
        try {
          return await withGitHubReader(this.reader,budget,async reader => {
            await fence?.();
            const material = await budget.run(() => reader.readExact(initial.reference,connection.authentication,budget.signal));
            this.credentials.assertGitHubMaterial(initial.reference,initial.github.proof,material);
            const checked = this.checkMaterial(material);
            await fence?.();
            return checked;
          });
        } catch {
          budget.check();
          throw new GitHubFailure("authority-denied");
        }
      };
      await readCustody();
      if ((await current("issue")).authorityPin !== admitted) throw new GitHubFailure("authority-denied");
      const authority: VerificationAuthority = { signal: budget.signal,
        ...(budget.cancellation && { cancellation: budget.cancellation }),assertCurrent };
      const checked = await readCustody(assertCurrent);
      const partition = fingerprint([namespacePin,identity.organisationId,connectorId,connection.accountId]);
      await this.verifier.checkRepository(connection,checked,repositoryId,authority,async issue => {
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
      await readCustody(assertCurrent);
      budget.check();
      return githubRepositoryCheckResult.parse({ repositoryId,verified: true });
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
