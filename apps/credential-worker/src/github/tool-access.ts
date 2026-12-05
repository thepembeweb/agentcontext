import { IamState,MongoExecutionStore,MongoExecutionTools,currentExecutionPolicy,fingerprint,type ExecutionAuthority,
  type MongoCredentialLifecycle,type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { githubAgentReadId,githubReadCapability,githubReadVersion } from "@agentcontext/contracts/github-reads";
import { ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";
import type { Clock,IdGenerator } from "@agentcontext/ports";
import type { ExecutionFence } from "@agentcontext/domain/execution";
import { credentialActor,type credentialSessionProof } from "../session";
import { githubOperationBudget,githubToolReadRequest,type GitHubCredentialAction,type GitHubOperationControl } from "./action";
import { GitHubFailure } from "./transport";
import type { z } from "zod";

const retrievalRequest = githubToolReadRequest.omit({ arguments: true,credentialRevision: true });

export function githubToolAccess(runtime: MongoInfrastructure,clock: Clock,ids: IdGenerator,organisationId: string,
  lifecycle: MongoCredentialLifecycle,configurationPin: string,authority: ExecutionAuthority,action: GitHubCredentialAction) {
  const open = async (proof: z.input<typeof credentialSessionProof>,workspaceId: string,fence: ExecutionFence,control: GitHubOperationControl) => {
    const budget = githubOperationBudget(clock,control);
    const actor = await budget.run(() => credentialActor(runtime,clock,organisationId,workspaceId,proof))
      .catch(() => { budget.check(); throw new GitHubFailure("authority-denied"); });
    const store = new MongoExecutionStore(runtime,actor,fence.simulationGeneration,authority,clock,ids,budget.signal);
    const effects = new MongoExecutionTools(store,fence,async (unit,intent) => {
      const { row,scope,tx,now } = unit, { value: execution } = row;
      if (!row.authorityRole || execution.trigger || !githubAgentReadId(intent.tool.id) ||
        intent.tool.version !== githubReadVersion || intent.effect !== "read-only" || !intent.connectorId || !intent.resource ||
        intent.resource.members || intent.resource.region !== undefined) throw new GitHubFailure("authority-denied");
      const state = new IamState(tx,scope.organisationId);
      const stored = await state.one("exec_definitions",{ workspaceId,kind: "tool","value.id": intent.tool.id,"value.version": intent.tool.version });
      const def = ToolDefinitionDto.safeParse(stored?.value);
      if (!def.success || def.data.status !== "active" || def.data.sideEffect !== "read-only" ||
        def.data.connectorRequirement?.providerId !== "github" || def.data.connectorRequirement.capabilities.length !== 1 ||
        def.data.connectorRequirement.capabilities[0] !== githubReadCapability) throw new GitHubFailure("authority-denied");
      const decision = await currentExecutionPolicy(tx,{
        ...scope,generation: scope.simulationGeneration,role: row.authorityRole,principalId: row.principalId,
        agentProfileId: execution.agentProfileId,profileVersionId: execution.compositionSnapshot.agentProfileVersionId,
        graph: execution.compositionSnapshot.graph,tool: intent.tool,invocationId: intent.invocationId,
        resource: intent.resource,connectorId: intent.connectorId,argumentHash: intent.argumentsHash,attemptId: null,capability: githubReadCapability
      },now);
      if (decision.effect === "deny") throw new GitHubFailure("authority-denied");
      return { approvalRequired: decision.effect === "approval-required",
        validUntil: Math.min(row.authorityUntil,decision.validUntil ?? Infinity) };
    },{ lifecycle,configurationPin });
    return { actor,effects,budget };
  };
  return {
    async execute(proof: z.input<typeof credentialSessionProof>,input: unknown,control: GitHubOperationControl) {
      const request = githubToolReadRequest.safeParse(input);
      if (!request.success) throw new GitHubFailure("authority-denied");
      const { workspaceId,receipt,principalId,sessionId } = request.data;
      const { actor,effects,budget } = await open(proof,workspaceId,receipt.fence,control);
      if (principalId !== actor.principalId || sessionId !== actor.sessionId) throw new GitHubFailure("authority-denied");
      return action.executeRead(effects,request.data,budget);
    },
    async retrieve(proof: z.input<typeof credentialSessionProof>,input: unknown,control: GitHubOperationControl) {
      const request = retrievalRequest.safeParse(input);
      if (!request.success) throw new GitHubFailure("authority-denied");
      const { workspaceId,receipt,principalId,sessionId,tool,connectorId } = request.data;
      const { actor,effects,budget } = await open(proof,workspaceId,receipt.fence,control);
      if (principalId !== actor.principalId || sessionId !== actor.sessionId) throw new GitHubFailure("authority-denied");
      try {
        const fetchResult = () => budget.run(() => effects.retrieve(receipt.invocationId,"tool:"+receipt.attemptId));
        const result = await fetchResult();
        if (!result?.resource || result.tool.id !== tool.id || result.tool.version !== tool.version || result.connectorId !== connectorId) {
          throw new GitHubFailure("authority-denied");
        }
        const repositoryId = Number(result.resource.id);
        const active = await budget.run(() => runtime.transaction("github-result-custody",tx =>
          lifecycle.activeGitHub(actor,connectorId,repositoryId,configurationPin,tx),"snapshot",
        { signal: budget.signal,remainingMS: budget.remainingMS }));
        await action.readCustody(active,budget,async () => {
          if (fingerprint(await fetchResult()) !== fingerprint(result)) throw new GitHubFailure("authority-denied");
        });
        return result;
      } catch {
        budget.check();
        throw new GitHubFailure("authority-denied");
      }
    }
  };
}
