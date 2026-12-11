import { IamState,MongoTriggers,PersistenceError,fingerprint,type Attribution,
  type TaskOwner,type TransactionContext } from "@agentcontext/adapters-mongodb";
import { firstTriggerDue,monitors,taskOf,validateTaskMonitoring } from "@agentcontext/application";
import { taskExecutionInput } from "@agentcontext/application/execution";
import { TaskOptionsDto,TaskReviewReceiptDto } from "@agentcontext/contracts";
import { TaskExecutionInputDto } from "@agentcontext/contracts/execution";
import { isProtectedAwsInvestigation,lambdaToolContracts,lambdaToolOperation } from "@agentcontext/contracts/lambda-tools";
import { canChangeTask,defaultConnectorRestrictions,inspectJson,lambdaResource,sameConnectorTarget,taskConditionMetrics,taskLimits,
  taskTriggerId,taskVersionId,triggerLimits,type AgentTaskConfiguration,type TriggerState,type TriggerVersion } from "@agentcontext/domain";
import { effectiveExecutionLimits } from "@agentcontext/domain/execution";
import { fenceCurrentPermission } from "./current-iam";
import { selectOwned } from "./task-background-authority";
import { durableComposition,type DurableExecutionDependencies } from "./durable-execution";

const unavailable = (): never => { throw new PersistenceError("not_found"); };

export function taskAuthoring(tx: TransactionContext,scope: TaskOwner,actor: Attribution,requestId: string,
  repo: MongoTriggers,deps: DurableExecutionDependencies,current: () => boolean) {
  const state = new IamState(tx,scope.organisationId);
  const { workspaceId } = scope;
  const now = () => deps.clock.now().getTime();

  async function candidate(profileId: string) {
    const org = await state.organisation();
    if (!org || !(org.connectorPolicy.restrictions ?? defaultConnectorRestrictions).allowBackground) return unavailable();
    const { profile,snapshot } = await durableComposition(tx,actor,profileId);
    const connector = snapshot.connectorBindings[0], resource = connector?.resourceIds[0], region = connector?.regions?.[0];
    const targetResource = resource && region ? lambdaResource(resource,region) : null;
    if (!isProtectedAwsInvestigation(snapshot) || !connector || connector.mode !== "managed" || !targetResource ||
      connector.resourceIds.length !== 1 || connector.regions?.length !== 1 || snapshot.skills.length ||
      snapshot.knowledgeScopes.length || snapshot.policyReferences.length) return unavailable();
    const connectorId = connector.connectorId, agent = { resource: { type: "agent" as const,id: profileId,workspaceId } };
    const { pin } = await fenceCurrentPermission(tx,actor,"agent:execute",async () => ({ scope: agent,value: null }),deps.clock,[
      { action: "agent:read",scope: agent },
      { action: "connector:read",scope: { resource: { type: "connector",id: connectorId,workspaceId } } },
      ...snapshot.tools.flatMap(({ tool }) => {
        const target = { resource: { type: "tool" as const,id: tool.id,workspaceId } };
        return [{ action: "tool:read" as const,scope: target },{ action: "tool:execute" as const,scope: target }];
      })
    ]);
    const activation = await state.one("connector_activations",{ workspaceId,id: connectorId,mode: "managed",status: "active" });
    const share = await state.one("connector_shares",{ workspaceId,connectorId,status: "active" });
    const credential = activation && await state.one("connector_credentials",{ "binding.connectorId": connectorId,
      "binding.originId": activation.originId,"binding.workspaceId": null,"binding.ownerId": null,"binding.provider": "aws",
      "binding.authentication": "managed-role",revokedAt: null });
    if (!credential?.activeVersion || !share?.targets || !activation || now() >= pin.validUntil) return unavailable();
    const bindings = snapshot.tools.map(({ tool }) => {
      const op = lambdaToolOperation(tool);
      if (!op) return unavailable();
      const target = { providerResourceId: targetResource.resourceId,region: targetResource.region,capability: lambdaToolContracts[op].capability };
      if (!connector.requiredCapabilities.includes(target.capability) || !share.targets!.some(value => sameConnectorTarget(value,target)) ||
        !activation.resources.some(value => value.member.provider === "aws" && value.member.providerResourceId === target.providerResourceId &&
          value.member.region === target.region && value.capabilities.includes(target.capability))) return unavailable();
      return { ...target,connectorId,consentId: "task-option-" + fingerprint([scope,snapshot.agentProfileVersionId,credential.revision,target]),
        credentialVersion: credential.revision,delegationId: null };
    });
    if (!bindings.length) return unavailable();
    return { choice: { agentProfileId: profileId,agentProfileVersionId: snapshot.agentProfileVersionId,selectionRevision: credential.revision,
      consentIds: bindings.map(b => b.consentId),connectorId,resource: targetResource.resourceId,region: targetResource.region,
      name: profile.value.name },snapshot,bindings,current: () => current() && now() < pin.validUntil };
  }

  async function prepare(configuration: AgentTaskConfiguration,ordinal: number) {
    const { trigger,notificationPolicy } = configuration;
    if (inspectJson(configuration,8192,{ content: true,optionalFields: true }) !== "allow" ||
      /https?:\/\/|javascript:|```|<script\b/iu.test(configuration.name) ||
      trigger.schedule.kind === "interval" && trigger.schedule.minutes < taskLimits.minimumIntervalMinutes ||
      trigger.schedule.kind === "once" && Date.parse(trigger.schedule.at) <= now()) throw new PersistenceError("invalid_input");
    const { choice,snapshot,bindings,current: eligible } = await candidate(trigger.agentProfileId);
    if (choice.agentProfileVersionId !== trigger.agentProfileVersionId || choice.selectionRevision !== trigger.selectionRevision ||
      fingerprint(choice.consentIds) !== fingerprint(trigger.consentIds)) throw new PersistenceError("conflict");
    const version: TriggerVersion = { version: ordinal,composition: snapshot,input: trigger,bindings };
    const executionInput = TaskExecutionInputDto.parse(taskExecutionInput(trigger,configuration.instructions));
    validateTaskMonitoring(configuration,version,now());
    if (notificationPolicy.kind !== "none" && notificationPolicy.destination.kind === "conversation") {
      const { conversationId: id } = notificationPolicy.destination;
      const row = await tx.collection("task_conversations").findOne({ ...scope,id,deleted: false });
      if (!row || row.value.origin && row.value.origin.agentProfileId !== trigger.agentProfileId ||
        !(await tx.collection("task_conversations").updateOne({ ...scope,id,deleted: false },
          { $inc: { publicationFence: 1 } })).modifiedCount) return unavailable();
    }
    const { connectorId,resource,region } = choice;
    const receipt = TaskReviewReceiptDto.parse({ nextRunAt: firstTriggerDue(trigger,now()),composition: snapshot,executionInput,privateSkill: null,
      scope: { connectorId,resource,region },effectiveBudgets: effectiveExecutionLimits(configuration.requestedBudgets,
        effectiveExecutionLimits(snapshot.executionLimits,deps.ceilings)),
      ...(monitors(configuration) && { monitoring: { metrics: taskConditionMetrics(configuration.condition),
        destination: notificationPolicy.kind === "none" ? null : notificationPolicy.destination.kind } }) });
    if (!eligible()) return unavailable();
    return { receipt,version,eligible };
  }

  const receipt = (row: TriggerState) => ({ task: taskOf(row),versionId: taskVersionId(row.task!.id,1) });
  const recover = (operationId: string) => {
    const match = repo.taskSummaries().find(row => row.creationKey === operationId);
    return match ? repo.task(match.id) : null;
  };
  async function save(row: TriggerState,previous: number,action: "task:create" | "trigger:version",eligible: () => boolean) {
    const taskId = row.task!.id;
    const id = "task-authoring-" + fingerprint([scope,taskId,row.definition.revision,action]);
    if (!await repo.commit(row,previous,{ id,organisationId: scope.organisationId,workspaceId,actorId: scope.ownerId,
      action,requestId,resourceType: "task",resourceId: taskId,timestamp: row.definition.updatedAt,outcome: "success",
      metadata: { taskRevision: row.definition.revision,revisionId: taskVersionId(taskId,row.definition.version) } },eligible))
      throw new PersistenceError("conflict");
  }

  return {
    async options() {
      const profiles = await state.bounded("profile_bindings",{ workspaceId,"value.status": "active" },triggerLimits.definitions);
      const choices = [];
      for (const profile of profiles) {
        try { choices.push((await candidate(profile.id)).choice); }
        catch (error) { if (!(error instanceof PersistenceError) || error.code !== "not_found") throw error; }
      }
      return TaskOptionsDto.parse({ generation: scope.generation,choices });
    },
    recover(operationId: string) {
      const row = recover(operationId);
      return row && receipt(row);
    },
    async review(configuration: AgentTaskConfiguration,generation: number) {
      if (generation !== scope.generation) throw new PersistenceError("conflict");
      return (await prepare(configuration,1)).receipt;
    },
    async create(configuration: AgentTaskConfiguration,generation: number,operationId: string,activate: boolean) {
      if (generation !== scope.generation || activate) throw new PersistenceError("conflict");
      const existing = recover(operationId);
      if (existing) {
        if (fingerprint(existing.task!.versions[0]!.configuration) !== fingerprint(configuration)) throw new PersistenceError("conflict");
        return receipt(existing);
      }
      const { version,eligible } = await prepare(configuration,1);
      const id = "task-" + fingerprint([scope,operationId]), timestamp = deps.clock.now().toISOString();
      const row: TriggerState = { definition: { ...scope,id: taskTriggerId(id),principalId: scope.ownerId,revision: 1,version: 1,
        status: "paused",reason: null,createdAt: timestamp,updatedAt: timestamp,nextDue: null,lastOccurrence: null },
        versions: [version],occurrences: [],task: { id,creationKey: operationId,activatedOnCreate: false,draft: true,unfulfilled: false,
          versions: [{ configuration,createdAt: timestamp }],runs: [],cancelling: [],settled: [] } };
      await save(row,0,"task:create",eligible);
      return receipt(row);
    },
    async replace(taskId: string,command: { generation: number; expectedRevision: number; expectedVersionId: string;
      configuration: AgentTaskConfiguration }) {
      const row = selectOwned(repo.task(taskId),actor,taskId,command);
      const d = row.definition, task = row.task!;
      if (!canChangeTask(taskOf(row).status,"version") || d.version >= taskLimits.versions || task.cancelling.length ||
        row.occurrences.some(o => o.status === "preparing" || o.executionId && !task.settled.includes(o.executionId))) throw new PersistenceError("conflict");
      const { version,eligible } = await prepare(command.configuration,d.version + 1);
      const previous = d.revision++;
      d.version++;
      d.updatedAt = deps.clock.now().toISOString();
      d.status = "paused";
      d.reason = null;
      task.unfulfilled = false;
      row.versions.push(version);
      task.versions.push({ configuration: command.configuration,createdAt: d.updatedAt });
      await save(row,previous,"trigger:version",eligible);
      return { changed: true };
    }
  };
}
