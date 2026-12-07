import type { KeyObject } from "node:crypto";
import { IamState,MongoExecutionStore,MongoExecutionTools,currentExecutionPolicy,fingerprint,githubDisclosureBasis,githubDisclosureRequestDigest,type ExecutionAuthority,
  type MongoCredentialLifecycle,type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { githubAgentReadId,githubDisclosureDecision,githubDisclosureRequest,githubReadCapability,githubReadVersion } from "@agentcontext/contracts/github-reads";
import { ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";
import type { Clock,IdGenerator } from "@agentcontext/ports";
import type { ExecutionFence } from "@agentcontext/domain/execution";
import { credentialActor,credentialReadActor,type credentialSessionProof } from "../session";
import { githubOperationBudget,githubToolReadRequest,type GitHubCredentialAction,type GitHubOperationControl } from "./action";
import { GitHubFailure } from "./transport";
import type { z } from "zod";

import { githubRetrievalRequest } from "./workload-requests";
export { githubRetrievalRequest } from "./workload-requests";

export function githubToolAccess(runtime: MongoInfrastructure,clock: Clock,ids: IdGenerator,organisationId: string,
  lifecycle: MongoCredentialLifecycle,configurationPin: string,authority: ExecutionAuthority,action: GitHubCredentialAction,
  evidenceKeys: { privateKey: KeyObject; publicKey: KeyObject }) {
  const effectsFor = (store: MongoExecutionStore,fence: ExecutionFence) => new MongoExecutionTools(store,fence,async (unit,intent) => {
      const { row,scope,tx,now } = unit, { value: execution } = row;
      if (!row.authorityRole || execution.trigger || !githubAgentReadId(intent.tool.id) ||
        intent.tool.version !== githubReadVersion || intent.effect !== "read-only" || !intent.connectorId || !intent.resource ||
        intent.resource.members || intent.resource.region !== undefined) throw new GitHubFailure("authority-denied");
      const state = new IamState(tx,scope.organisationId);
      const stored = await state.one("exec_definitions",{ workspaceId: scope.workspaceId,kind: "tool","value.id": intent.tool.id,"value.version": intent.tool.version });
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
  },undefined,undefined,{ lifecycle,configurationPin,evidenceKeys });
  const open = async (proof: z.input<typeof credentialSessionProof>,workspaceId: string,fence: ExecutionFence,control: GitHubOperationControl) => {
    const budget = githubOperationBudget(clock,control);
    const actor = await budget.run(() => credentialActor(runtime,clock,organisationId,workspaceId,proof))
      .catch(() => { budget.check(); throw new GitHubFailure("authority-denied"); });
    const store = new MongoExecutionStore(runtime,actor,fence.simulationGeneration,authority,clock,ids,budget.signal);
    return { actor,effects: effectsFor(store,fence),budget };
  };
  async function admit(proof: z.input<typeof credentialSessionProof>,input: unknown,control:GitHubOperationControl) {
    const request = githubToolReadRequest.safeParse(input);
    if (!request.success) throw new GitHubFailure("authority-denied");
    const { workspaceId,receipt,principalId,sessionId } = request.data;
    const { actor,effects,budget } = await open(proof,workspaceId,receipt.fence,control);
    if (principalId !== actor.principalId || sessionId !== actor.sessionId) throw new GitHubFailure("authority-denied");
    return { effects,data:request.data,budget };
  }
  return {
    async inspectExecution(proof:z.input<typeof credentialSessionProof>,input:unknown,control:GitHubOperationControl) {
      const { effects,data,budget } = await admit(proof,input,control);
      await action.inspectRead(effects,data,budget);
    },
    async execute(proof: z.input<typeof credentialSessionProof>,input: unknown,control: GitHubOperationControl) {
      const { effects,data,budget } = await admit(proof,input,control);
      return action.executeRead(effects,data,budget);
    },
    async retrieve(proof: z.input<typeof credentialSessionProof>,input: unknown,control: GitHubOperationControl) {
      const request = githubRetrievalRequest.safeParse(input);
      if (!request.success) throw new GitHubFailure("authority-denied");
      const { workspaceId,receipt,principalId,sessionId,tool,connectorId } = request.data;
      const { actor,effects,budget } = await open(proof,workspaceId,receipt.fence,control);
      if (principalId !== actor.principalId || sessionId !== actor.sessionId) throw new GitHubFailure("authority-denied");
      try {
        const txBudget = { signal: budget.signal,remainingMS: budget.remainingMS };
        const fetchResult = () => budget.run(() => effects.githubResultForCustody(receipt,txBudget));
        const first = await fetchResult(),{ result,active } = first;
        if (!result.resource || result.tool.id !== tool.id || result.tool.version !== tool.version || result.connectorId !== connectorId) {
          throw new GitHubFailure("authority-denied");
        }
        await action.readCustody(active,budget,async () => {
          if (fingerprint(await fetchResult()) !== fingerprint(first)) throw new GitHubFailure("authority-denied");
        });
        return result;
      } catch {
        budget.check();
        throw new GitHubFailure("authority-denied");
      }
    },
    async disclose(proof: { sessionToken: string },input: unknown,control: GitHubOperationControl) {
      const parsed = githubDisclosureRequest.safeParse(input);
      if (!parsed.success) throw new GitHubFailure("authority-denied");
      const request = parsed.data,budget = githubOperationBudget(clock,control);
      const { workspaceId,executionId,simulationGeneration } = request;
      const txBudget = { signal: budget.signal,remainingMS: budget.remainingMS };
      try {
        const actor = await budget.run(() => credentialReadActor(runtime,clock,organisationId,workspaceId,proof));
        const store = new MongoExecutionStore(runtime,actor,simulationGeneration,authority,clock,ids,budget.signal);
        const observe = () => budget.run(() => store.withExecution(executionId,"result",async u => {
          const basis = await githubDisclosureBasis(u,request.kind);
          if (basis.digest !== request.dependencies) throw new GitHubFailure("authority-denied");
          const observations = [];
          for (const { receipt } of basis.dependencies) {
            const { active,validUntil } = await effectsFor(store,receipt.fence).verifyGitHubResult(u,receipt);
            observations.push({ active,validUntil });
          }
          return observations;
        },undefined,undefined,txBudget));
        const initial = await observe();
        // Every observation has its own signed evidence and policy check. Observations
        // sharing the exact material reference and proof need one physical custody read.
        const material = new Map(initial.map(({ active }) => [fingerprint([active.reference,active.github.proof]),active]));
        for (const active of material.values()) await action.readCustody(active,budget);
        const latest = await observe();
        const validUntil = Math.min(budget.deadline,...latest.map(entry => entry.validUntil));
        if (fingerprint(latest) !== fingerprint(initial) || validUntil <= clock.now().getTime()) throw new GitHubFailure("authority-denied");
        return githubDisclosureDecision.parse({ requestDigest: githubDisclosureRequestDigest(actor,request),validUntil });
      } catch {
        budget.check();
        throw new GitHubFailure("authority-denied");
      }
    }
  };
}
