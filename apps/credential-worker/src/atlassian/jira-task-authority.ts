import {
  currentExecutionPolicy, fingerprint, IamPlatform, IamState, MongoExecutionApprovals, MongoExecutionStore, MongoExecutionTools,
  type Attribution, type ExecutionAuthority, type MongoInfrastructure, type TransactionContext
} from "@agentcontext/adapters-mongodb";
import { evaluateScopedPermission } from "@agentcontext/application";
import { ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";
import { ResolveApprovalDto } from "@agentcontext/contracts";
import {
  IndependentJiraTaskApprovalPreviewDto, IndependentJiraTaskEligibilityResultDto, IndependentJiraTaskOutcomeDto,
  type IndependentJiraTaskEligibility, type IndependentJiraTaskProposalDto, type IndependentJiraTaskReviewDto,
  type IndependentJiraTaskMutation, type IndependentJiraTaskProviderOutcome, type IndependentJiraTaskTarget, type JiraCreateInputDto
} from "@agentcontext/contracts/jira-write";
import {
  canonicalJson, defaultApprovalRule, independentJiraTaskCreation, isIndependentJiraTaskCreation, jiraProjectId, sha256,
  WorkspaceRoles, type ApprovalBinding, type WorkspaceRole
} from "@agentcontext/domain";
import { sameToolAttemptReceipt, type ToolInvocationIntent } from "@agentcontext/domain/execution";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import type { z } from "zod";
import { AtlassianFailure } from "./transport";

type Proposal = z.infer<typeof IndependentJiraTaskProposalDto>;
type Review = z.infer<typeof IndependentJiraTaskReviewDto>;
type Args = z.infer<typeof JiraCreateInputDto>;
type Unit = Parameters<Parameters<MongoExecutionStore["withProtectedToolExecution"]>[2]>[0];
export type JiraTaskCredentialCheck = "binding" | "prepare" | "ready";
type Connector = (tx: TransactionContext, owner: Attribution, target: IndependentJiraTaskTarget, key: string,
  check: JiraTaskCredentialCheck) => Promise<number>;
const { tool, capability, effect, inputSchema, outputSchema } = independentJiraTaskCreation;
const deny = (): never => { throw new AtlassianFailure("authority-denied"); };

export function independentJiraTaskAuthority(runtime: MongoInfrastructure, actor: Attribution, clock: Clock, ids: IdGenerator,
  authority: ExecutionAuthority, connector: Connector, signal: AbortSignal) {
  const now = () => clock.now().getTime();
  const store = (generation: number) => new MongoExecutionStore(runtime, actor, generation, authority, clock, ids, signal);

  async function assess(u: Unit, target: IndependentJiraTaskTarget, deadline: number, intent: ToolInvocationIntent, args: Args,
    check: JiraTaskCredentialCheck = "binding", attemptId: string | null = null, disclosing = false) {
    const { row, scope, tx } = u, e = row.value, id = target.binding.id;
    const pinned = e.compositionSnapshot.tools.find(entry => isIndependentJiraTaskCreation(entry.tool));
    const binding = e.compositionSnapshot.connectorBindings.find(entry => entry.connectorId === id);
    if (signal.aborted || !row.authorityRole || e.trigger || (!disclosing && (e.completedAt || e.cancellationRequestedAt || !row.deadlineMs)) ||
        pinned?.connectorId !== id || binding?.mode !== "independent" || !binding.requiredCapabilities.includes(capability) ||
        !binding.resourceIds.includes(target.projectId) || !isIndependentJiraTaskCreation(intent.tool) ||
        intent.effect !== effect || intent.maxAttempts !== 1 || intent.connectorId !== id ||
        intent.resource?.id !== jiraProjectId(args.projectKey) || intent.resource.region !== undefined || intent.resource.members ||
        intent.argumentsHash !== await sha256(canonicalJson(args))) return deny();

    const state = new IamState(tx, scope.organisationId);
    const definition = ToolDefinitionDto.safeParse((await state.one("exec_definitions", {
      workspaceId: scope.workspaceId, kind: "tool", "value.id": tool.id, "value.version": tool.version
    }))?.value);
    if (!definition.success || definition.data.status !== "active" || definition.data.sideEffect !== effect ||
        definition.data.maxAttempts !== 1 || fingerprint(definition.data.inputSchema) !== fingerprint(inputSchema) ||
        (target.creation && fingerprint(definition.data.outputSchema) !== fingerprint(outputSchema)) ||
        definition.data.connectorRequirement?.providerId !== "jira" ||
        fingerprint(definition.data.connectorRequirement.capabilities) !== fingerprint([capability])) deny();

    const owner = { organisationId: scope.organisationId, workspaceId: scope.workspaceId,
      principalId: row.principalId, sessionId: row.sessionId };
    const decision = await currentExecutionPolicy(tx, {
      ...scope, generation: scope.simulationGeneration, principalId: row.principalId, role: row.authorityRole,
      agentProfileId: e.agentProfileId, profileVersionId: e.compositionSnapshot.agentProfileVersionId,
      graph: e.compositionSnapshot.graph, tool, connectorId: id, capability, resource: intent.resource,
      invocationId: intent.invocationId, attemptId, argumentHash: intent.argumentsHash
    }, u.now, true);
    if (decision.effect !== "approval-required" || !decision.governing) return deny();

    const requiringApproval = [];
    for (const ref of decision.applicable) {
      const stored = await state.one("exec_policy_current", { workspaceId: scope.workspaceId, "value.id": ref.id, "value.revision": ref.version });
      if (!stored) return deny();
      if (stored.value.effect === "approval-required") requiringApproval.push({ ref, rule: stored.value.approval ?? defaultApprovalRule });
    }
    const obligations = requiringApproval.length ? requiringApproval.map(row => row.ref) : [decision.governing];
    const rules = requiringApproval.length ? requiringApproval.map(row => row.rule) : [defaultApprovalRule];
    const minimumRole = WorkspaceRoles[Math.min(...rules.map(rule => WorkspaceRoles.indexOf(rule.minimumRole)))]!;
    const connectorUntil = await connector(tx, owner, target, args.projectKey, check);
    const validUntil = Math.min(deadline, connectorUntil, decision.validUntil ?? Infinity,
      disclosing ? Infinity : Math.min(row.deadlineMs!, row.authorityUntil, u.dispatchUntil ?? Infinity));
    if (now() >= validUntil) deny();
    const approval: ApprovalBinding = { organisationId: scope.organisationId, workspaceId: scope.workspaceId,
      executionId: scope.executionId, generation: scope.simulationGeneration, principalId: owner.principalId,
      agentProfileId: e.agentProfileId, profileVersionId: e.compositionSnapshot.agentProfileVersionId, graph: e.compositionSnapshot.graph,
      tool, invocationId: intent.invocationId, argumentHash: intent.argumentsHash, hashAlgorithm: intent.argumentHashAlgorithm,
      connectorId: id, capability, resource: intent.resource, knowledgeScopes: [], citation: null, obligations,
      preview: IndependentJiraTaskApprovalPreviewDto.parse({
        operation: "jira-create-issue@2", parameters: args, issueType: "Task", provider: "atlassian-jira",
        projectId: target.projectId, cloudId: target.binding.cloudId, authorityHash: fingerprint(target),
        ...(target.creation && { creation: target.creation })
      })
    };
    return { binding: approval, epoch: decision.epoch, minimumRole, validUntil,
      expiresAt: Math.min(validUntil, ...rules.map(rule => u.now + rule.lifetimeMs)) };
  }

  async function reviewer(u: Unit, minimum: WorkspaceRole, reviewerId: string, connectorId: string) {
    const { organisationId, workspaceId } = u.scope;
    if (reviewerId === u.row.principalId) deny();
    const state = new IamState(u.tx, organisationId), platform = new IamPlatform(state);
    const membership = await platform.memberships.findByWorkspaceAndUser(workspaceId, reviewerId);
    const account = await state.account({ id: reviewerId });
    const workspace = await state.workspace(workspaceId), organisation = await state.organisation();
    if (!membership || membership.status !== "active" || WorkspaceRoles.indexOf(membership.role) > WorkspaceRoles.indexOf(minimum) ||
        !account || account.user.status !== "active" || account.user.mustChangePassword || !workspace || !organisation) return deny();
    const grants = await platform.grants.listByWorkspace(workspaceId);
    let deadline = Infinity;
    for (const [type, id, action] of [["agent", u.row.value.agentProfileId, "agent:read"],
      ["tool", tool.id, "tool:read"], ["connector", connectorId, "connector:read"]] as const) {
      const proof = evaluateScopedPermission({ organisation, workspace, membership, user: account.user, grants,
        action, resource: { workspaceId, type, id }, now: new Date(u.now) });
      if (!proof.decision.allowed) deny();
      deadline = Math.min(deadline, proof.validUntil ?? Infinity);
    }
    return deadline;
  }

  type Assessment = Awaited<ReturnType<typeof assess>>;
  async function admissionApproval(u: Unit, current: Assessment, approvalId: string) {
    const state = new IamState(u.tx, u.scope.organisationId);
    const row = (await state.one("exec_approvals", { ...u.scope, "value.id": approvalId }))?.value;
    if (!row || !["approved", "consumed"].includes(row.status) || row.resolution?.decision !== "approved" ||
        row.epoch !== current.epoch || row.minimumRole !== current.minimumRole ||
        !row.binding.connectorId || fingerprint(row.binding) !== fingerprint(current.binding)) return deny();
    if (row.consumption) {
      const receipt = row.consumption.receipt;
      const invocation = await state.one("exec_invocations", { ...u.scope, "value.invocationId": receipt.invocationId });
      const attempt = await state.one("exec_attempts", { ...u.scope, "value.invocationId": receipt.invocationId, "value.ordinal": 1 });
      if (invocation?.value.status !== "running" || !attempt || attempt.issuedAt || attempt.outcome ||
          !sameToolAttemptReceipt(attempt.value, receipt)) return deny();
    }
    const reviewerUntil = await reviewer(u, current.minimumRole, row.resolution.actorId, row.binding.connectorId);
    const validUntil = Math.min(current.validUntil, reviewerUntil, Date.parse(row.expiresAt));
    if (signal.aborted || now() >= validUntil) return deny();
    return validUntil;
  }

  function approvals(owner: MongoExecutionStore, target: IndependentJiraTaskTarget, deadline: number, admissionId?: string) {
    return new MongoExecutionApprovals(owner, async (u, binding, stage) => {
      if (binding.preview.operation !== "jira-create-issue@2") return deny();
      const state = new IamState(u.tx, u.scope.organisationId);
      const intent = await state.one("exec_invocations", { ...u.scope, "value.invocationId": binding.invocationId });
      if (!intent) return deny();
      const current = await assess(u, target, deadline, intent.value, binding.preview.parameters, admissionId ? "ready" : "binding");
      const caller = await new IamPlatform(state).memberships.findByWorkspaceAndUser(u.scope.workspaceId, actor.principalId);
      if (!caller || caller.status !== "active") return deny();
      if (admissionId) return { ...current, actorRole: caller.role, validUntil: await admissionApproval(u, current, admissionId) };
      const prior = await state.one("exec_approvals", { ...u.scope, "value.binding.invocationId": binding.invocationId });
      const reviewerId = stage === "review" ? actor.principalId : prior?.value.resolution?.actorId;
      const until = reviewerId ? await reviewer(u, current.minimumRole, reviewerId, target.binding.id) : Infinity;
      return { ...current, validUntil: Math.min(current.validUntil, until), actorRole: caller.role };
    });
  }

  function proposal(request: Proposal, admissionId?: string) {
    const { target, deadline, fence, intent, args } = request;
    const owner = store(fence.simulationGeneration);
    const effects = new MongoExecutionTools(owner, fence, async (u, pending) => {
      const current = await assess(u, target, deadline, pending, args, admissionId ? "ready" : "binding");
      const validUntil = admissionId ? await admissionApproval(u, current, admissionId) : current.validUntil;
      return { approvalRequired: true, validUntil };
    });
    return { owner, effects, approval: approvals(owner, target, deadline, admissionId), target, deadline, fence, intent, args };
  }

  async function consumed(u: Unit, input: IndependentJiraTaskEligibility, disclosing = false) {
    const { receipt, target, deadline, args, approvalId } = input;
    const state = new IamState(u.tx, u.scope.organisationId);
    const invocation = await state.one("exec_invocations", { ...u.scope, "value.invocationId": receipt.invocationId });
    const attempt = await state.one("exec_attempts", { ...u.scope, "value.invocationId": receipt.invocationId, "value.ordinal": receipt.ordinal });
    const approval = (await state.one("exec_approvals", { ...u.scope, "value.id": approvalId, "value.status": "consumed" }))?.value;
    if (!invocation || receipt.ordinal !== 1 || !attempt || !sameToolAttemptReceipt(attempt.value, receipt) ||
        !approval?.consumption || !sameToolAttemptReceipt(approval.consumption.receipt, receipt) ||
        approval.resolution?.decision !== "approved" ||
        (!disclosing && (invocation.value.status !== "running" || attempt.issuedAt || attempt.outcome || u.dispatchUntil === undefined))) return deny();
    const current = await assess(u, target, disclosing ? Number.MAX_SAFE_INTEGER : deadline, invocation.value, args,
      disclosing ? "binding" : "ready", receipt.attemptId, disclosing);
    if (approval.epoch !== current.epoch || fingerprint(approval.binding) !== fingerprint(current.binding) ||
        approval.minimumRole !== current.minimumRole) return deny();
    const approverUntil = await reviewer(u, current.minimumRole, approval.resolution.actorId, target.binding.id);
    const validUntil = Math.min(approverUntil, current.validUntil, disclosing ? Infinity : Date.parse(approval.expiresAt));
    if (signal.aborted || now() >= validUntil) return deny();
    return { invocation: invocation.value, current, validUntil };
  }

  function readOutcome(input: IndependentJiraTaskMutation, reconcile: boolean) {
    const { fence } = input.receipt, owner = store(fence.simulationGeneration);
    const effects = new MongoExecutionTools(owner, fence, async () => deny());
    return owner.withExecution(fence.executionId, "result", async u => {
      const { validUntil } = await consumed(u, input, true);
      u.fenceProtectedTool();
      const outcome = IndependentJiraTaskOutcomeDto.parse(await effects.independentJiraTaskOutcome(u, input));
      let executionSettlement: "open" | "settled" = "open";
      if (reconcile) {
        const status = outcome.status;
        if (status === "confirmed" || status === "rejected" || status === "operator-review-required") {
          executionSettlement = await owner.settleForegroundJiraTask(u, status);
        } else if (status === "fresh-approval-required" || status === "not-issued" && await u.tx.collection("exec_attempts").findOne({
          ...u.scope, "value.attemptId": input.receipt.attemptId, outcome: { $ne: null }
        })) {
          // An admission can be preparing to issue. Only durable evidence of non-dispatch closes it.
          executionSettlement = await owner.settleForegroundJiraTask(u, "not-issued");
        }
      }
      if (signal.aborted || now() >= validUntil) return deny();
      return { outcome, executionSettlement };
    });
  }

  return {
    prepare(tx: TransactionContext, draft: Proposal) {
      return store(draft.fence.simulationGeneration).withProtectedToolExecution(tx, draft.fence, async u => {
        if (u.dispatchUntil === undefined) return deny();
        const current = await assess(u, draft.target, draft.deadline, draft.intent, draft.args, "prepare");
        return { validUntil: current.validUntil, epoch: current.epoch };
      });
    },
    async request(input: Proposal) {
      const p = proposal(input);
      const admitted = await p.effects.ensureIntent(p.intent);
      const record = "record" in admitted ? admitted.record : undefined;
      if (!record) return deny();
      const binding = await p.owner.withExecution(p.fence.executionId, "tool",
        async u => (await assess(u, p.target, p.deadline, record, p.args)).binding, p.fence);
      return p.approval.request(p.fence, binding);
    },
    list(input: Review) {
      return approvals(store(input.simulationGeneration), input.target, input.deadline).list(input.executionId);
    },
    resolve(input: Review, raw: unknown) {
      return approvals(store(input.simulationGeneration), input.target, input.deadline)
        .resolve(input.executionId, input.approvalId, ResolveApprovalDto.parse(raw));
    },
    async admit(input: Proposal, approvalId: string) {
      const p = proposal(input, approvalId);
      const current = await p.approval.lookup(p.fence, p.intent.invocationId);
      if (!current || current.id !== approvalId || !["approved", "consumed"].includes(current.status) ||
          now() >= Date.parse(current.expiresAt)) return deny();
      const invocation = await p.effects.find(p.intent.invocationId);
      if (!invocation) return deny();
      const receipt = invocation.status === "running" ? invocation.attempts.at(-1) :
        await p.effects.claim(invocation.invocationId, invocation.revision).then(result => "receipt" in result ? result.receipt : undefined);
      if (!receipt || fingerprint(receipt.fence) !== fingerprint(p.fence)) return deny();
      const accepted = await p.approval.consume(p.fence, approvalId, receipt);
      return accepted.consumption.receipt;
    },
    async fence(tx: TransactionContext, input: IndependentJiraTaskEligibility) {
      const { receipt, target, args, approvalId } = input;
      return store(receipt.fence.simulationGeneration).withProtectedToolExecution(tx, receipt.fence, async u => {
        const { invocation, current, validUntil } = await consumed(u, input);
        return IndependentJiraTaskEligibilityResultDto.parse({
          observation: "eligible", organisationId: u.scope.organisationId, workspaceId: u.scope.workspaceId,
          principalId: u.row.principalId, tool, capability, args, target, receipt, approvalId,
          argumentHash: invocation.argumentsHash, policyEpoch: current.epoch, observedAt: now(), validUntil
        });
      });
    },
    mutation(input: IndependentJiraTaskMutation) {
      const { receipt } = input, { fence } = receipt;
      const effects = new MongoExecutionTools(store(fence.simulationGeneration), fence, async (u, intent, stage) => {
        if (stage !== "issue" || intent.invocationId !== receipt.invocationId) return deny();
        const { validUntil } = await consumed(u, input);
        return { validUntil, approvalRequired: true };
      });
      return {
        issue: (budget: { signal: AbortSignal; remainingMS(): number }) => effects.issueIndependentJiraTask(input, budget),
        invalidate: (budget: { signal: AbortSignal; remainingMS(): number }) => effects.invalidateUnissuedJiraTask(input, budget),
        settle: (outcome: IndependentJiraTaskProviderOutcome) => effects.settleIndependentJiraTask(input, outcome)
      };
    },
    async outcome(input: IndependentJiraTaskMutation) {
      return (await readOutcome(input, false)).outcome;
    },
    reconcile(input: IndependentJiraTaskMutation) {
      return readOutcome(input, true);
    }
  };
}
