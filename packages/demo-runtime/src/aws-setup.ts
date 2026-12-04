import type { AwsSetupCreation, AwsSetupList, AwsSetupMutation, AwsSetupView as Status } from "@agentcontext/contracts";
import { PlatformConflictError, PlatformNotFoundError, type RequestActor } from "@agentcontext/application";
import { awsRoleArn, awsSetupConsoleUrl, awsSetupIdentity, awsSetupName, awsSetupPageSize, awsSetupRolePath, awsSetupScopeChanged, awsSetupTemplateVersion,
  normalizeAwsSetupSettings, permitsCredential, renderAwsSetupTemplate } from "@agentcontext/domain";
import type { AuthorisationService, AuthorisationWriteProof, Clock, IdGenerator, OrganisationRepository } from "@agentcontext/ports";
const unavailable = () => new PlatformNotFoundError("AWS connector setup unavailable");
const changed = () => new PlatformConflictError("AWS setup changed or is already in progress");
const trustedPrincipal = "arn:aws:iam::000000000000:role/agentcontext/simulated-action";

async function hash(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes),b => b.toString(16).padStart(2,"0")).join("");
}

/** Generation-scoped setup fixture. Existing synthetic verification and workspace shares use their existing directory. */
export function simulatedAwsSetup(deps: { iam: AuthorisationService; organisations: OrganisationRepository;
  clock: Clock; ids: IdGenerator; current(proof: AuthorisationWriteProof): boolean }) {
  const statuses = new Map<string,Status>(), receipts = new Map<string,{ fingerprint: string; id: string }>();
  const installed = new Map<string,number>();
  async function authority(actor: RequestActor,allowBlocked = false) {
    const proof = await deps.iam.requireForWrite({ ...actor,action: "organisation:connector:manage" });
    const org = await deps.organisations.findById(actor.organisationId);
    if (!org || (!allowBlocked && !permitsCredential(org.connectorPolicy,"aws","managed-role",false))) throw unavailable();
    const guard = () => { if (!deps.current(proof)) throw changed(); };
    guard();
    return guard;
  }
  function find(actor: RequestActor,id: string,expected?: number) {
    const data = statuses.get(id);
    if (!data || data.ownership.organisationId !== actor.organisationId) throw unavailable();
    if (expected !== undefined && data.setupRevision !== expected) throw changed();
    return data;
  }
  async function artifact(data: Status) {
    const { stackName,stackRegion,accountId,expectedRoleArn,templateVersion,setupRevision,mode } = data;
    const template = renderAwsSetupTemplate({ ...data,trustedPrincipal });
    return { template,digest: await hash(template),stackName,stackRegion,accountId,expectedRoleArn,templateVersion,setupRevision,mode,
      capability: "CAPABILITY_NAMED_IAM" as const,consoleUrl: awsSetupConsoleUrl(stackRegion) };
  }
  return {
    async list(actor: RequestActor,query: AwsSetupList) {
      await authority(actor,true);
      const rows = [...statuses.values()].filter(s => s.ownership.organisationId === actor.organisationId &&
        (!query.after || s.id > query.after)).sort((a,b) => a.id < b.id ? -1 : 1);
      return { mode: "simulated" as const,items: rows.slice(0,awsSetupPageSize),next: rows.length > awsSetupPageSize ? rows[awsSetupPageSize-1]!.id : null };
    },
    async create(actor: RequestActor,input: AwsSetupCreation) {
      const { accountId,partition,accessProfile,operationId } = input;
      const settings = normalizeAwsSetupSettings({ ...input,name: input.name ?? awsSetupName,logFunctions: input.logFunctions ?? [] });
      const guard = await authority(actor);
      const id = deps.ids.next("aws-guided-simulation");
      const name = awsSetupIdentity(await hash(JSON.stringify([actor.organisationId,id,accountId,accessProfile])));
      guard();
      const commandHash = JSON.stringify([accountId,partition,accessProfile,settings]);
      const key = JSON.stringify([actor.organisationId,operationId]), existing = receipts.get(key);
      if (existing) {
        if (existing.fingerprint !== commandHash) throw changed();
        return find(actor,existing.id);
      }
      if ([...statuses.values()].some(s => s.ownership.organisationId === actor.organisationId &&
        s.accountId === accountId && s.accessProfile === accessProfile && s.status !== "disabled")) throw changed();
      const timestamp = deps.clock.now().toISOString();
      const data: Status = { ...settings,id,accountId,partition,accessProfile,ownership: { type: "organisation",organisationId: actor.organisationId },
        mode: "simulated",provider: "aws",authentication: "managed-role",expectedRoleName: name,expectedRolePath: awsSetupRolePath,
        expectedRoleArn: awsRoleArn(accountId,name),stackName: name,templateVersion: awsSetupTemplateVersion,profileVersion: 1,regionListVersion: 1,
        status: "pending_setup",progress: "template_ready",setupRevision: 2,configurationRevision: 1,accessRevision: 1,stackRegionLocked: false,createdBy: actor.principalId,
        createdAt: timestamp,updatedAt: timestamp,acknowledgedAt: null };
      statuses.set(id,data);
      receipts.set(key,{ fingerprint: commandHash,id });
      return data;
    },
    async inspect(actor: RequestActor,id: string) {
      await authority(actor,true);
      return find(actor,id);
    },
    async change(actor: RequestActor,id: string,command: AwsSetupMutation) {
      await authority(actor,command.operation === "disable");
      const data = find(actor,id,command.expectedRevision);
      if (data.status !== "pending_setup") throw unavailable();
      if (command.operation === "resume") return data;
      const patch: Partial<Status> = {};
      if (command.operation === "configure") {
        const settings = normalizeAwsSetupSettings(command.settings);
        if (installed.has(id) && settings.stackRegion !== data.stackRegion) throw changed();
        Object.assign(patch,settings);
        if (awsSetupScopeChanged(data,settings)) {
          Object.assign(patch,{ configurationRevision: data.configurationRevision+1,accessRevision: data.accessRevision+1,
            acknowledgedAt: null,progress: "template_ready" });
        }
      } else if (command.operation === "acknowledge") {
        if (data.progress !== "template_ready" || installed.get(id) !== data.configurationRevision) throw changed();
        Object.assign(patch,{ progress: "awaiting_verification",acknowledgedAt: deps.clock.now().toISOString() });
      } else {
        Object.assign(patch,{ status: "disabled",progress: "disabled",acknowledgedAt: null,accessRevision: data.accessRevision+1 });
      }
      const next = { ...data,...patch,setupRevision: data.setupRevision+1,updatedAt: deps.clock.now().toISOString() };
      statuses.set(id,next);
      return next;
    },
    async template(actor: RequestActor,id: string,revision: number) {
      const guard = await authority(actor), data = find(actor,id,revision);
      if (data.status !== "pending_setup") throw unavailable();
      const result = await artifact(data);
      guard();
      find(actor,id,revision);
      installed.set(id,data.configurationRevision);
      statuses.set(id,{ ...data,stackRegionLocked: true });
      return result;
    },
    async parameters(actor: RequestActor,id: string,revision: number) {
      const guard = await authority(actor), data = find(actor,id,revision);
      if (data.status !== "pending_setup") throw unavailable();
      if (installed.get(id) !== data.configurationRevision) throw changed();
      const { digest } = await artifact(data), externalId = await hash(`synthetic-aws-setup-v1/${id}`);
      guard();
      find(actor,id,revision);
      return { setupRevision: revision,digest,externalId };
    }
  };
}
