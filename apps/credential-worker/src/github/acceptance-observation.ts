import { verify,type KeyObject } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "@agentcontext/domain";
import { githubId } from "@agentcontext/contracts/github-setup";
import { githubDeploymentConfigurationHash } from "./acceptance-deployment";
import { verifyGitHubApproval,type GitHubDeploymentPlan } from "./acceptance-plan";
import { GitHubFailure,GitHubLocalCredentialExpiry,GitHubTransport,type GitHubFetch } from "./transport";
import { repository } from "./verification";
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
const globalId = z.string().min(1).max(512);
const repositoryIdentity = repository.and(z.object({
  node_id:globalId.optional(),owner:z.object({ node_id:globalId.optional() })
}).transform(value => ({ nodeId:value.node_id,ownerNodeId:value.owner.node_id })));
const contentsResponse = z.object({
  data:z.object({ node:z.object({
    id:globalId,visibility:z.enum(["PRIVATE","INTERNAL","PUBLIC"]),owner:z.object({ id:globalId }),
    refs:z.object({ nodes:z.array(z.object({ name:z.string().min(1).max(1024) })).max(1) }).nullable().optional()
  }).nullable() }).nullable().optional(),
  errors:z.array(z.object({ type:z.string().optional(),path:z.array(z.union([z.string(),z.number()])).max(8).optional() })).max(8).optional()
});

// Repository names can be reassigned between requests. Resolve the Contents field on the immutable node in the same request.
const contentsQuery = `query ObserveGitHubContents($repositoryId: ID!) {
  node(id: $repositoryId) {
    ... on Repository {
      id
      visibility
      owner { id }
      refs(refPrefix: "refs/heads/", first: 1) { nodes { name } }
    }
  }
}`;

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
    if (entry.original.authentication === "github-fine-grained-token" && now >= entry.original.expiresAt) {
      prior.delete(approved.original.baselineAttemptId);
      return { outcome:"local-authority-denied" as const,dispatched:0 };
    }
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
      const { data } = await transport.request(repositoryIdentity,{ ...request,path:"/repositories/"+entry.original.repositoryId },authority);
      if (data.id !== entry.original.repositoryId || data.ownerId !== entry.original.accountId || data.visibility !== "private" || data.disabled === true)
        return { outcome:"inconclusive" as const,dispatched };
      if (entry.original.partition === "contents") {
        if (!data.nodeId || !data.ownerNodeId) return { outcome:"inconclusive" as const,dispatched };
        const { data:contents } = await transport.request(contentsResponse,{
          ...request,path:"/graphql",body:{ query:contentsQuery,variables:{ repositoryId:data.nodeId } }
        },authority);
        await current();
        if (contents.errors?.some(error => error.type === "RATE_LIMITED")) throw new GitHubFailure("rate-limited");
        const node = contents.data?.node;
        if (node?.id !== data.nodeId || node.owner.id !== data.ownerNodeId || node.visibility !== "PRIVATE")
          return { outcome:"inconclusive" as const,dispatched };
        if (contents.errors?.length) {
          if (!node.refs && contents.errors.every(error =>
            error.type === "FORBIDDEN" && error.path?.[0] === "node" && error.path[1] === "refs"))
            throw new GitHubFailure("insufficient-permissions");
          return { outcome:"inconclusive" as const,dispatched };
        }
        if (!node.refs) return { outcome:"inconclusive" as const,dispatched };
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
