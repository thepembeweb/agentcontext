import { z } from "zod";
import { evaluateScopedPermission } from "@agentcontext/application";
import { IamState, MongoCredentialLifecycle, MongoInfrastructure, PersistenceError, type Attribution } from "@agentcontext/adapters-mongodb";
import { sourceProviderResource } from "@agentcontext/domain";
import { internalId, SecretFailure, type SecretMaterial, type SecretReader } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";

const pin = z.object({ jobId: internalId,stageOperationId: internalId,bindingRevision: z.number().int().positive(),
  credentialRevision: z.number().int().positive() }).strict();
type Pin = z.infer<typeof pin>;
/** Construct only inside a trusted acquisition workload after the M6.3 job stage is admitted. */
export class CredentialAcquisition {
  constructor(private readonly runtime: MongoInfrastructure, private readonly credentials: MongoCredentialLifecycle,
    private readonly reader: SecretReader, private readonly clock: Clock,
    private readonly provider: { acquire(jobId: string, sourceId: string, material: SecretMaterial): Promise<void> }) {}
  async execute(authenticated: Attribution,input: Pin) {
    const actor = structuredClone(authenticated), admitted = pin.safeParse(input);
    if (!admitted.success) throw new SecretFailure("invalid-request");
    const p = admitted.data;
    const current = () => this.runtime.transaction("credential-acquisition",async tx => {
      const state = new IamState(tx,actor.organisationId), ws = actor.workspaceId;
      const job = await state.one("knowledge_jobs",{ workspaceId: ws,id: p.jobId,"value.status": "running","value.currentStage": "fetching",
        stageOperationId: p.stageOperationId,bindingVersion: p.bindingRevision,createdBy: actor.principalId });
      if (!job || job.stageAuthorityUntil === undefined) throw new PersistenceError("not_found");
      const source = await state.one("source_bindings",{ workspaceId: ws,id: job.value.sourceId,revision: p.bindingRevision });
      const organisation = await state.organisation(), workspace = await state.workspace(ws);
      const account = await state.account({ id: actor.principalId });
      const membership = await state.one("iam_memberships",{ workspaceId: ws,userId: actor.principalId,status: "active" });
      if (!source?.value.connectorId || !workspace || !organisation || !membership || !account) throw new PersistenceError("not_found");
      const resource = { type: "knowledge-source" as const,id: source.id,workspaceId: ws };
      const grants = (await state.bounded("iam_grants",{ workspaceId: ws,"value.resourceId": source.id,"value.resourceType": resource.type },256)).map(r => r.value);
      const context = { workspace,organisation,membership,user: account.user,grants,resource,now: this.clock.now() };
      const read = evaluateScopedPermission({ ...context,action: "knowledge:read" });
      const write = evaluateScopedPermission({ ...context,action: "knowledge:update" });
      if (!read.decision.allowed || !write.decision.allowed) throw new PersistenceError("not_found");
      const connector = await state.one("connector_activations",{ workspaceId: ws,id: source.value.connectorId,status: "active",mode: workspace.connectorAccessMode });
      if (!connector) throw new PersistenceError("not_found");
      const row = await state.one("connector_credentials",{ "binding.workspaceId": workspace.connectorAccessMode === "managed" ? null : ws,
        "binding.connectorId": connector.id,"binding.originId": connector.originId,revision: p.credentialRevision,revokedAt: null });
      const target = row && sourceProviderResource(source.value,row.binding.ownerId !== null);
      if (!row || !target || (source.value.type === "git" ? "github" : source.value.type) !== row.binding.provider) throw new PersistenceError("not_found");
      const selected = await this.credentials.active(actor,row.binding,{ providerResourceId: target.providerResourceId,region: null,
        capability: "read",purpose: "derived-read",credentialVersion: p.credentialRevision },tx);
      if (selected.github) throw new PersistenceError("not_found");
      return { ...selected,sourceId: source.id,validUntil: Math.min(job.stageAuthorityUntil ?? Infinity,selected.validUntil,read.validUntil ?? Infinity,write.validUntil ?? Infinity) };
    });
    const before = await current();
    const value = await this.reader.readExact(before.reference,before.credential.authentication);
    const after = await current();
    const until = Math.min(after.validUntil,after.credential.expiresAt ?? Infinity,
      value.authentication === "temporary-session" ? value.expiresAt : Infinity);
    if (after.reference.store !== before.reference.store || after.reference.versionId !== before.reference.versionId || after.reference.credentialId !== before.reference.credentialId ||
      after.sourceId !== before.sourceId || value.authentication !== after.credential.authentication ||
      !Number.isFinite(until) || !(this.clock.now().getTime() < until)) throw new SecretFailure("access-denied");
    try { await this.provider.acquire(p.jobId,after.sourceId,value); }
    catch { throw new SecretFailure("unknown-outcome"); }
  }
}
