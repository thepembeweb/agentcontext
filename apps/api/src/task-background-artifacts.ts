import { appendAudit,fingerprint,IamState,MongoArtifacts,MongoArtifactUploads,MongoTriggers,PersistenceError,
  type Attribution,type MongoInfrastructure,type TaskOwner,type TransactionContext } from "@agentcontext/adapters-mongodb";
import { ArtifactService,AuditService,PlatformNotFoundError } from "@agentcontext/application";
import { InvestigationProvenanceDto,serializeReport } from "@agentcontext/contracts";
import { lambdaToolContracts,lambdaToolOperation } from "@agentcontext/contracts/lambda-tools";
import { canonicalJson,sha256,type ArtifactSource,type StoredArtifactVersion } from "@agentcontext/domain";
import { fenceCurrentPermission,fenceWorkspacePermission } from "./current-iam";
import { executionAuthority,type DurableExecutionDependencies } from "./durable-execution";
import { loadTaskReport } from "./task-background-evidence";

const unavailable = (): never => { throw new PlatformNotFoundError("Artifact source unavailable"); };
type Guard = () => boolean;
export type TaskArtifactStorage = (scope: TaskOwner) => Promise<{
  objects: ConstructorParameters<typeof MongoArtifactUploads>[2]; graceMs: number
}>;

export async function openBackgroundArtifacts(runtime: MongoInfrastructure, scope: TaskOwner, caller: Attribution,
  deps: DurableExecutionDependencies, storage: TaskArtifactStorage) {
  const authority = executionAuthority(deps);
  const now = () => deps.clock.now().getTime();

  async function source(tx: TransactionContext, input: ArtifactSource, current: Guard) {
    if (!current() || input.kind !== "lambda-investigation") return unavailable();
    const state = new IamState(tx,scope.organisationId);
    const key = { workspaceId: scope.workspaceId,simulationGeneration: scope.generation,executionId: input.executionId };
    const row = await state.one("exec_records",{ ...key,principalId: scope.ownerId });
    if (!row || row.value.status !== "succeeded" || !row.value.background || !row.value.trigger) return unavailable();
    const e = row.value, origin = row.value.trigger;
    const task = await MongoTriggers.read(tx,scope,origin.triggerId);
    if (!task?.task?.settled.includes(e.id)) return unavailable();
    const { validUntil } = await authority.check(tx,caller,e,"result",true);
    const content = await loadTaskReport(tx,e);
    if (!content || content.id !== e.id + ":report" || content.mode !== "simulated-graph" || content.citations.length) return unavailable();
    const version = task.versions[origin.version - 1];
    if (!version) return unavailable();
    const authorities = [];
    for (const link of content.evidence) {
      const invocation = await state.one("exec_invocations",{ ...key,"value.invocationId": link.invocationId,"value.status": "succeeded" });
      const evidence = await state.one("exec_evidence",{ ...key,invocationId: link.invocationId,ref: link.resultRef,attemptId: link.attemptId });
      const op = lambdaToolOperation(link.tool);
      const bindings = op && version.bindings.filter(binding => binding.capability === lambdaToolContracts[op].capability &&
        binding.connectorId === invocation?.value.connectorId);
      const binding = bindings && bindings[0];
      if (!invocation || !evidence?.awsProjection || invocation.value.argumentsHash !== evidence.argumentHash ||
        fingerprint(invocation.value.tool) !== fingerprint(link.tool) || !binding || bindings.length !== 1) return unavailable();
      authorities.push({ invocationId: link.invocationId,connectorId: binding.connectorId,credentialVersion: binding.credentialVersion,
        consentIds: [binding.consentId],delegationIds: binding.delegationId ? [binding.delegationId] : [] });
    }
    const composition = e.compositionSnapshot;
    const provenance = InvestigationProvenanceDto.parse({ source: input,principalId: scope.ownerId,background: e.background,
      agentProfileId: composition.agentProfileId,agentProfileVersionId: composition.agentProfileVersionId,graph: composition.graph,
      compositionDigest: fingerprint(composition),authorities,citations: [],
      evidence: content.evidence.map(({ id,invocationId,attemptId,resultRef }) => ({ id,invocationId,attemptId,resultRef })) });
    return { content,provenance,mode: content.mode,completeness: content.status,current: () => current() && now() < validUntil };
  }

  async function checked(tx: TransactionContext, version: StoredArtifactVersion, current: Guard) {
    const fresh = await source(tx,version.source,current);
    if (canonicalJson(fresh.provenance) !== canonicalJson(version.provenance) ||
      await sha256(canonicalJson(fresh.content)) !== version.digest || !fresh.current()) return unavailable();
    return fresh.current;
  }

  const fence = async (tx: TransactionContext, id: string | undefined, manage: boolean) => {
    if (!id) return fenceWorkspacePermission(tx,caller,"artifact:read",deps.clock);
    const resource = { resource: { type: "artifact" as const,id,workspaceId: scope.workspaceId } };
    return fenceCurrentPermission(tx,caller,"artifact:read",async () => ({ scope: resource,value: null }),deps.clock,
      manage ? [{ action: "artifact:manage",scope: resource }] : []);
  };
  const repo = await MongoArtifacts.open(runtime,scope,async (tx,artifact,version) => {
    if (!version) return unavailable();
    const { pin } = await fence(tx,artifact.id,true);
    await checked(tx,version,() => now() < pin.validUntil);
  });
  const { objects,graceMs } = await storage(scope);
  const audit = new AuditService({ append: event => runtime.transaction("task-artifact-audit",tx => appendAudit(tx,event)),
    listByOrganisation: async () => [] },deps.clock,deps.ids);

  return new ArtifactService({
    repo,audit,storage: new MongoArtifactUploads(runtime,scope,objects,deps.clock,graceMs),serializeReport,
    generation: scope.generation,current: () => true,clock: deps.clock,
    async authorize(actor,ws,id,manage) {
      if (actor.principalId !== scope.ownerId || actor.organisationId !== scope.organisationId || ws !== scope.workspaceId) return unavailable();
      try {
        const { pin } = await runtime.transaction("task-artifact-access",tx => fence(tx,id,manage));
        return () => now() < pin.validUntil;
      } catch (error) {
        if (error instanceof PersistenceError && error.code === "not_found") return unavailable();
        throw error;
      }
    },
    sources: {
      capture: (_actor,_ws,input,current) => runtime.transaction("task-artifact-source",tx => source(tx,input,current)),
      guard: (_actor,_ws,version,current) => runtime.transaction("task-artifact-source",tx => checked(tx,version,current))
    },
    auditDisclosure: (event,current,version) => runtime.transaction("task-artifact-export",async tx => {
      const saved = repo.get(version.artifactId)?.versions.find(v => v.version === version.version);
      if (!saved) return false;
      const { pin } = await fence(tx,version.artifactId,false);
      const valid = await checked(tx,saved,() => current() && now() < pin.validUntil);
      if (!valid()) return false;
      await appendAudit(tx,event);
      return valid();
    })
  });
}
