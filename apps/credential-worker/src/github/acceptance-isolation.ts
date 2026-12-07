import { IamState,PersistenceError,type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { SecretFailure } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";
import type { z } from "zod";
import { credentialActor,type credentialSessionProof } from "../session";
import { githubDeploymentConfigurationHash as digest } from "./acceptance-deployment";
import type { GitHubDeploymentPlan } from "./acceptance-plan";
import { GitHubFailure } from "./transport";
import { githubIsolationChallenge,githubIsolationDenials,type GitHubIsolationCheck,type GitHubOperationControl } from "./workload-requests";

export function githubAuthorityDenied(error:unknown) {
  return (error instanceof GitHubFailure && error.code === "authority-denied") ||
    (error instanceof PersistenceError && error.code === "not_found") ||
    (error instanceof SecretFailure && error.code === "access-denied");
}

export async function verifyGitHubCanonicalAdmission<T>(admit:(request:T)=>Promise<void>, valid:T, invalid:readonly T[]) {
  await admit(valid);
  for (const request of invalid) {
    try { await admit(request); }
    catch (error) {
      if (githubAuthorityDenied(error)) continue;
      throw error;
    }
    throw new GitHubFailure("unavailable");
  }
}

export function githubBootstrapIsolation(runtime:MongoInfrastructure,clock:Clock,scope:GitHubDeploymentPlan["scope"],
  deploymentDigest:string,bootNonce:string) {
  type Denial = keyof z.output<typeof githubIsolationDenials>;
  const observed = new Map<string,Set<Denial | "execute" | "snapshot">>();
  const deny = () => new GitHubFailure("authority-denied");
  const denied = (checks:Set<Denial | "execute" | "snapshot">,reason:Denial) => {
    checks.add(reason);
    return { status:403 as const,body:{ denied:reason } };
  };
  function confirmed(sessionId:string,checks:Set<Denial | "execute" | "snapshot">) {
    if (!checks.has("execute") || !checks.has("snapshot")) return undefined;
    const result = githubIsolationDenials.safeParse(Object.fromEntries(
      [...checks].filter(check=>check!=="execute" && check!=="snapshot").map(check=>[check,"denied"])
    ));
    if (!result.success) return undefined;
    return { bootNonce,authenticated:result.data,digest:digest([deploymentDigest,bootNonce,sessionId,result.data]) };
  }
  return {
    confirmation() {
      for (const [session,checks] of observed) {
        const confirmation = confirmed(session,checks);
        if (confirmation) return confirmation;
      }
    },
    async check(proof:z.output<typeof credentialSessionProof>,check:GitHubIsolationCheck,{ cancellation }:GitHubOperationControl) {
      cancellation?.throwIfAborted();
      const { organisationId,agentWorkspaceId,knowledgeWorkspaceId } = scope;
      const actor = await credentialActor(runtime,clock,organisationId,agentWorkspaceId,proof);
      const { principalId,sessionId } = actor;
      const member = await runtime.transaction("github-bootstrap-isolation-actor",async tx => {
        const state = new IamState(tx,organisationId);
        for (const [workspaceId,type] of [[agentWorkspaceId,"agent"],[knowledgeWorkspaceId,"knowledge"]] as const) {
          const workspace = await state.workspace(workspaceId);
          const membership = await state.one("iam_memberships",{ workspaceId,userId:principalId,status:"active" });
          if (workspace?.type !== type || workspace.status !== "active" || !membership) return false;
        }
        return true;
      });
      cancellation?.throwIfAborted();
      if (!member) throw deny();
      const identity = (label:string) => digest([bootNonce,sessionId,label]);
      const invocationId = identity("invocation"), executionId = identity("execution");
      const challenge = githubIsolationChallenge.parse({ bootNonce,
        execute:{ ...actor,connectorId:identity("agent-connector"),credentialRevision:1,
          tool:{ id:"github.repository.get",version:1 },arguments:{ repositoryId:scope.repositoryIds[0] },
          receipt:{ invocationId,attemptId:invocationId+":a1",ordinal:1,
            fence:{ executionId,simulationGeneration:1,workerId:identity("worker"),leaseId:identity("lease"),fencingToken:1 } } },
        snapshot:{ workspaceId:knowledgeWorkspaceId,sourceId:identity("source"),connectorId:identity("knowledge-connector"),sourceRevision:1 }
      });
      if (check.kind === "challenge") {
        if (!observed.has(sessionId)) {
          if (observed.size >= 8) throw deny();
          observed.set(sessionId,new Set());
        }
        return { status:200 as const,body:challenge };
      }
      const checks = observed.get(sessionId);
      if (!checks) throw deny();
      if (check.kind === "execute") {
        const { connectorId,arguments:args,receipt,...attribution } = check.input;
        const { connectorId:expectedConnector,arguments:expectedArgs,receipt:expectedReceipt,...expectedActor } = challenge.execute;
        if (digest(attribution) !== digest(expectedActor)) throw deny();
        const same = [connectorId === expectedConnector,digest(args) === digest(expectedArgs),digest(receipt) === digest(expectedReceipt)];
        const count = same.filter(Boolean).length;
        if (count === 2) {
          if (!same[0]) return denied(checks,"wrongConnector");
          if (!same[1] && args.repositoryId === scope.excludedRepositoryId) return denied(checks,"wrongRepository");
          if (!same[2]) return denied(checks,"wrongAttempt");
        }
        if (count !== 3) throw deny();
      } else {
        const { sourceRevision,...binding } = check.input;
        const { sourceRevision:expectedRevision,...expectedBinding } = challenge.snapshot;
        if (digest(binding) !== digest(expectedBinding)) throw deny();
        if (sourceRevision !== expectedRevision) return denied(checks,"wrongSourceRevision");
      }
      checks.add(check.kind);
      return { status:200 as const,body:{ matched:check.kind,confirmation:confirmed(sessionId,checks) ?? null } };
    }
  };
}
