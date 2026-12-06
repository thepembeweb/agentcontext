import { verify,type KeyObject } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "@agentcontext/domain";
import { githubId } from "@agentcontext/contracts/github-setup";
import { githubDeploymentConfigurationHash } from "./acceptance-deployment";
import { verifyGitHubApproval,type GitHubDeploymentPlan } from "./acceptance-plan";
import { GitHubFailure,GitHubLocalCredentialExpiry,GitHubTransport,type GitHubFetch } from "./transport";
import { githubContentsProbe,repository } from "./verification";
import type { Clock } from "@agentcontext/ports";

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z.string().min(1).max(160);
const time = z.number().int().positive().safe();
const retained = z.object({
  connectorId:id,workspaceId:id,repositoryId:githubId,accountId:githubId,baselineAttemptId:id,materialDigest:hash,
  authentication:z.enum(["github-installation","github-fine-grained-token"]),identityId:githubId,
  partition:z.enum(["metadata","contents"]),observedAt:time,expiresAt:time
}).strict();
const mechanisms = z.enum(["installation-token-revoked","installation-suspended","installation-removed",
  "repository-removed","pat-revoked","pat-expired","installation-token-expired"]);
const signed = z.object({ version:z.literal(1),campaign:id,deploymentDigest:hash,approvalId:id,runId:id,
  mechanism:mechanisms,operatorActionReference:id,original:retained,providerExpiresAt:time.optional(),
  deadline:time,maxAttempts:z.number().int().min(1).max(3),
  signature:z.string().regex(/^[a-zA-Z0-9_-]{86}$/u) }).strict();
export type OriginalGitHubObservation = z.output<typeof retained>;
const unavailable = () => new GitHubFailure("authority-denied");

export function verifyGitHubObservation(input: { plan: GitHubDeploymentPlan; deploymentDigest:string; approval:unknown;
  observation:unknown; verifier:KeyObject; clock:Clock }) {
  const { plan,approval,verifier,clock,deploymentDigest } = input;
  const grant = verifyGitHubApproval(approval,plan,clock.now(),verifier);
  const { signature,providerExpiresAt,...fields } = signed.parse(input.observation);
  const value = { ...fields,...(providerExpiresAt !== undefined && { providerExpiresAt }) };
  const { original,mechanism } = value;
  const { scope } = plan;
  const installation = original.authentication === "github-installation";
  if (grant.phase !== "upstream-observation" || value.campaign !== plan.campaign || value.approvalId !== grant.approvalId ||
      value.runId !== grant.runId || value.deploymentDigest !== deploymentDigest || value.deadline > grant.expiresAt ||
      clock.now().getTime() >= value.deadline || value.maxAttempts > grant.maxRequests ||
      original.workspaceId !== scope.agentWorkspaceId || original.accountId !== scope.accountId ||
      original.identityId !== (installation ? scope.installationId : scope.patUserId) ||
      !scope.repositoryIds.includes(original.repositoryId) || original.observedAt >= original.expiresAt ||
      (original.partition === "contents" ? value.maxAttempts !== 3 : value.maxAttempts > 2) ||
      (mechanism === "pat-expired" ? providerExpiresAt === undefined || providerExpiresAt <= original.observedAt ||
        providerExpiresAt >= original.expiresAt : providerExpiresAt !== undefined) ||
      (installation ? mechanism.startsWith("pat-") : !mechanism.startsWith("pat-") && mechanism !== "repository-removed") ||
      !verify(null,Buffer.from(canonicalJson(["agentcontext-github-upstream-observation-v1",value])),
        verifier,Buffer.from(signature,"base64url"))) throw unavailable();
  return value;
}

export function retainGitHubObservations(clock: Clock,deadline: number,report: (value: OriginalGitHubObservation) => void) {
  type Entry = { original: OriginalGitHubObservation; current(): Promise<void>; token(signal: AbortSignal): Promise<string> };
  const prior = new Map<string,Entry>();
  let inFlight = false;
  function remember(entry: Entry) {
    const original = retained.parse(entry.original);
    if (clock.now().getTime() >= deadline || prior.has(original.baselineAttemptId)) return;
    if (prior.size >= 16) prior.delete(prior.keys().next().value!);
    prior.set(original.baselineAttemptId,{ ...entry,original });
    report(original);
  }
  async function observe(approved: ReturnType<typeof verifyGitHubObservation>,dependencies: {
    send: GitHubFetch; current(): void; reserve(): void; signal?: AbortSignal;
  }) {
    const entry = prior.get(approved.original.baselineAttemptId);
    if (!entry || inFlight || githubDeploymentConfigurationHash(entry.original) !== githubDeploymentConfigurationHash(approved.original))
      throw unavailable();
    const remaining = Math.min(10_000,approved.deadline-clock.now().getTime(),deadline-clock.now().getTime());
    if (remaining < 1) throw unavailable();
    const installationExpiry = approved.mechanism === "installation-token-expired";
    const providerExpiry = installationExpiry ? entry.original.expiresAt : approved.providerExpiresAt;
    const now = clock.now().getTime();
    if (providerExpiry === undefined ? now >= entry.original.expiresAt : now < providerExpiry) throw unavailable();
    const signal = AbortSignal.any([AbortSignal.timeout(remaining),...(dependencies.signal ? [dependencies.signal] : [])]);
    const transport = new GitHubTransport(dependencies.send,clock);
    const outstanding = new Set<Promise<unknown>>();
    let dispatched = 0;
    const current = async () => {
      dependencies.current();
      await entry.current();
      dependencies.current();
    };
    prior.delete(approved.original.baselineAttemptId);
    inFlight = true;
    try {
      await current();
      const token = await entry.token(signal).catch(async (error:unknown) => {
        if (error instanceof GitHubFailure && error.code === "authority-denied") throw error;
        await current();
        if (entry.original.authentication === "github-fine-grained-token" &&
            clock.now().getTime() >= entry.original.expiresAt) throw new GitHubLocalCredentialExpiry();
        throw new GitHubFailure("unavailable");
      });
      const request = { token,missing:"repository-inaccessible" as const,
        ...(!installationExpiry && { credentialDeadline:entry.original.expiresAt }) };
      const authority = { signal,assertCurrent:current,trackTransport(work: Promise<unknown>) {
        const tracked = work.catch(() => {}).finally(() => { outstanding.delete(tracked); });
        outstanding.add(tracked);
      },beforeDispatch() {
        if (dispatched >= approved.maxAttempts) throw new GitHubFailure("busy");
        dependencies.reserve();
        dispatched++;
      } };
      const { data } = await transport.request(repository,{ ...request,path:"/repositories/"+entry.original.repositoryId },authority);
      if (data.id !== entry.original.repositoryId || data.ownerId !== entry.original.accountId || data.visibility !== "private" || data.disabled === true)
        return { outcome:"inconclusive" as const,dispatched };
      if (entry.original.partition === "contents") {
        const path = "/repos/"+encodeURIComponent(data.owner)+"/"+encodeURIComponent(data.name);
        let contentsDenial: GitHubFailure | undefined;
        try {
          await transport.request(githubContentsProbe,{ ...request,path:path+"/branches",query:{ per_page:"1" } },authority);
        } catch (error) {
          if (!(error instanceof GitHubFailure) ||
              !["insufficient-permissions","repository-inaccessible"].includes(error.code)) throw error;
          contentsDenial = error;
        }
        let pinned;
        try {
          ({ data:pinned } = await transport.request(repository,{ ...request,path },authority));
        } catch (error) {
          if (!(error instanceof GitHubFailure) ||
              !["insufficient-permissions","repository-inaccessible"].includes(error.code)) throw error;
          await current();
          return { outcome:"inconclusive" as const,dispatched };
        }
        if (pinned.id !== data.id || pinned.ownerId !== data.ownerId || pinned.fullName !== data.fullName ||
            pinned.visibility !== "private" || pinned.disabled === true) return { outcome:"inconclusive" as const,dispatched };
        if (contentsDenial) {
          await current();
          throw contentsDenial;
        }
      }
      await current();
      return { outcome:"accepted" as const,dispatched };
    } catch (error) {
      if (error instanceof GitHubLocalCredentialExpiry) return { outcome:"local-authority-denied" as const,dispatched };
      const code = error instanceof GitHubFailure ? error.code : "authority-denied";
      const outcomes: Partial<Record<GitHubFailure["code"],string>> = {
        "authority-denied":"local-authority-denied","invalid-credential":providerExpiry !== undefined ? "expired-credential" : "invalid-credential",
        "insufficient-permissions":"effective-permission-denied","repository-inaccessible":"repository-inaccessible","rate-limited":"rate-limited"
      };
      return { outcome:outcomes[code] ?? (code === "unavailable" && !dispatched ? "selected-provider-unavailable" : "inconclusive"),dispatched };
    } finally {
      if (outstanding.size) void Promise.allSettled([...outstanding]).then(() => { inFlight = false; });
      else inFlight = false;
    }
  }
  return { remember,observe,clear: () => prior.clear() };
}
