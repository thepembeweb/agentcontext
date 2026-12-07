import type { GitHubManagedStatus, GitHubManagementCommand, GitHubManagementPage } from "@agentcontext/contracts";
import { timingSafeEqual } from "node:crypto";
import { githubCallback, githubCredentialCandidate, githubInstallationRelease, githubSelection, githubSetupCreate, githubSetupVersion,
  githubWorkspaceEnrollment, githubWorkspaceScope, type GitHubConnection, type GitHubSetupStatus } from "@agentcontext/contracts/github-setup";
import { internalId, matchesResubmissionProof, versionReference, type StorageProvider, type SecretMaterial } from "@agentcontext/credential-management";
import { defaultConnectorRestrictions, permitsCredential, type ConnectorTarget } from "@agentcontext/domain";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import type { z } from "zod";
import type { MongoInfrastructure } from "./connection";
import type { CredentialPermission } from "./credential-lifecycle";
import { fail, PersistenceError } from "./errors";
import { assertGitHubConfiguration, fenceGitHubSetup } from "./github-setup-authority";
import { githubSetupBinding, type GitHubSetup, type GitHubAuthorityBinding } from "./github-setup-schema";
import { IamState } from "./iam-state";
import { actorOf, advanceWorkspaceRevision, appendAudit } from "./records";
import { decode, fingerprint, parse, type Attribution, type Row } from "./schema";
import type { TransactionBudget } from "./transaction";

type Version = z.infer<typeof githubSetupVersion>;
type Replacement = Pick<Extract<GitHubManagementCommand,{ operation: "prepare-replacement" }>,"operationId" | "expiresAt"> & Version;
type Callback = z.infer<typeof githubCallback>;
type Observation = { operation: "bind-installation"; claim: Callback } |
  { operation: "discover-repositories"; page: number } | { operation: "verify-repositories" };
interface VerificationContext {
  actor: Attribution;
  row: GitHubSetup;
  intent: Observation;
  authority: GitHubAuthorityBinding;
  proof: string;
}
function sameProof(a: string, b: string) {
  // Both operands are fixed-size digests validated at their respective boundaries.
  return timingSafeEqual(Buffer.from(a,"hex"), Buffer.from(b,"hex"));
}
function admissionDigest(row: GitHubSetup, proof: string) {
  return fingerprint([githubSetupBinding(row), row.ref, row.command, row.data.createdBy, row.creatorSessionId, proof]);
}
export interface GitHubEnrollment {
  organisationId: string; configurationId: string; configurationPin: string;
  connection: GitHubConnection; workspaceId: string | null; ownerId: string | null; namespacePin?: string;
}
type Projection = Row<"connector_activations">;
type Share = Row<"connector_shares">;
const readTarget = (id: number): ConnectorTarget => ({ providerResourceId: String(id), region: null, capability: "read" });
function resources(connectorId: string, ids: number[]): Projection["resources"] {
  return ids.map(id => ({ member: { connectorId, provider: "github", kind: "repository", region: null,
    providerResourceId: String(id) }, capabilities: ["read"] }));
}

/** Internal to the protected setup workload. Public callers receive only status and verifier metadata. */
export class MongoGitHubSetup {
  private readonly enrollment: GitHubEnrollment;
  constructor(private readonly runtime: MongoInfrastructure, private readonly permission: CredentialPermission,
    private readonly clock: Clock, private readonly ids: IdGenerator, private readonly provider: StorageProvider,
    enrollment: GitHubEnrollment, private readonly assertCurrentOperation?: () => void) { this.enrollment = structuredClone(enrollment); }

  private async audit(state: IamState, actor: Attribution, row: GitHubSetup, action: string) {
    await appendAudit(state.tx, { id: this.ids.next("github-setup-audit"), organisationId: row.organisationId,
      workspaceId: githubSetupBinding(row).workspaceId, actorId: actor.principalId, resourceType: "github-setup",
      resourceId: row.id, action: "github-setup:"+action, outcome: "success", requestId: row.operationId,
      timestamp: this.clock.now().toISOString(), metadata: { setupRevision: row.data.setupRevision,
        configurationRevision: row.data.configurationRevision, connectorAccessRevision: row.data.accessRevision } });
  }

  private async authorize(state: IamState, actor: Attribution, row: GitHubSetup, terminal: boolean, enrolled = false) {
    const binding = githubSetupBinding(row), config = this.enrollment;
    if (row.organisationId !== config.organisationId || binding.workspaceId !== config.workspaceId ||
      binding.ownerId !== config.ownerId || fingerprint(config.connection) !== fingerprint(row.connection) ||
      row.configurationId !== config.configurationId) fail("not_found");
    if (!terminal && !enrolled && row.configurationPin !== config.configurationPin) fail("conflict");
    return fenceGitHubSetup(state.tx, actor, row, this.permission, this.clock, terminal, enrolled);
  }

  prepareReplacement(actor: Attribution, request: Replacement) {
    const managed = this.enrollment.connection.authentication === "github-installation";
    if (managed !== (request.expiresAt === null)) fail("invalid_input");
    return this.create(actor,managed
      ? { operationId: request.operationId,authentication: "github-installation" }
      : { operationId: request.operationId,authentication: "github-fine-grained-token",expiresAt: request.expiresAt! },
    parse(githubSetupVersion,{ id: request.id,setupRevision: request.setupRevision,accessRevision: request.accessRevision }));
  }

  async create(who: Attribution, raw: z.input<typeof githubSetupCreate>, predecessor?: Version) {
    const actor = actorOf(who), input = parse(githubSetupCreate, raw), config = this.enrollment;
    const { connection, configurationId, configurationPin, organisationId, workspaceId, ownerId } = config;
    const managed = input.authentication === "github-installation";
    if (input.authentication !== connection.authentication || actor.organisationId !== organisationId ||
      (managed ? (workspaceId !== null || ownerId !== null) : (workspaceId !== actor.workspaceId || ownerId !== actor.principalId))) fail("not_found");
    const id = this.ids.next("github-setup"), originId = this.ids.next("github-installation");
    const binding = { organisationId, connectorId: id, originId, workspaceId, ownerId, provider: "github" as const,
      authentication: connection.authentication };
    const command = { connectorId: id, operationId: this.ids.next("github-storage"), expectedRevision: 0,
      expiresAt: managed ? null : input.expiresAt };
    const now = this.clock.now().toISOString();
    const identity = [input,configurationId,configurationPin,binding.workspaceId,binding.ownerId];
    const commandHash = fingerprint(predecessor ? [...identity,predecessor] : identity);
    const row = decode("github_connector_setups", { schemaVersion: 1, id, organisationId, originId,
      creatorSessionId: actor.sessionId, operationId: input.operationId, configurationId, configurationPin, connection,
      commandHash, command, ref: versionReference(binding, command.operationId, this.provider), callback: null,
      reservation: fingerprint(connection.authentication === "github-installation" ?
        ["installation",connection.appId,connection.installationId] : ["personal",organisationId,workspaceId,ownerId,id]),
      data: { id, ownership: workspaceId === null ? { type: "organisation", organisationId } : { type: "workspace", organisationId, workspaceId },
        createdBy: actor.principalId, configurationRevision: 1, setupRevision: 1, accessRevision: 1, selected: [],
        accountId: connection.accountId, installationId: null, authentication: connection.authentication,
        progress: "awaiting_material", createdAt: now, updatedAt: now } });
    const admit = () => this.runtime.transaction("github-create", async tx => {
      this.assertCurrentOperation?.();
      const state = new IamState(tx, organisationId);
      const { deadline } = await this.authorize(state, actor, row, false);
      const old = await state.one("github_connector_setups", { operationId: input.operationId });
      if (old) {
        if (old.commandHash !== commandHash) fail("conflict");
        await this.authorize(state, actor, old, false);
      } else {
        if (managed && (await state.one("github_connector_setups",{ configurationPin,releasedCredentialRevision: { $exists: true } }) ||
          await state.one("connector_credential_operations",{ state: "activated","verifiedProjection.github.configurationPin": configurationPin }))) fail("conflict");
        const replacement = predecessor && await this.replacementScope(state,actor,predecessor);
        const next = replacement ? decode("github_connector_setups",{
          ...row,replacesId: predecessor!.id,replacementScopes: replacement
        }) : row;
        await state.insert("github_connector_setups", next);
        await this.audit(state, actor, next, replacement ? "replacement-prepared" : "created");
      }
      if (!(this.clock.now().getTime() < deadline)) fail("not_found");
      this.assertCurrentOperation?.();
      return (old ?? row).data;
    });
    try { return await admit(); }
    catch (error) {
      if (!(error instanceof PersistenceError) || !["duplicate","unknown_outcome"].includes(error.code)) throw error;
      return admit().catch(retry => { if (retry instanceof PersistenceError && retry.code === "duplicate") fail("conflict"); throw retry; });
    }
  }

  private async replacementScope(state: IamState,actor: Attribution,expected: Version) {
    const predecessor = await state.one("github_connector_setups",{ id: expected.id });
    if (!predecessor) fail("not_found");
    const binding = githubSetupBinding(predecessor);
    if (binding.ownerId !== null && actor.principalId !== binding.ownerId) fail("not_found");
    await this.authorize(state,actor,predecessor,true);
    this.exact(predecessor,expected);
    const credential = await state.one("connector_credentials",{ credentialId: predecessor.ref.credentialId });
    if (!credential || fingerprint(credential.binding) !== fingerprint(binding) ||
        credential.initialOperation !== predecessor.command.operationId || credential.revokedAt === null ||
        credential.activeVersion !== null || credential.cleanup !== "scheduled" ||
        await state.one("github_connector_setups",{ replacesId: predecessor.id })) fail("conflict");

    if (binding.workspaceId === null) {
      if (predecessor.releasedCredentialRevision !== credential.revision || !predecessor.releasedScopes?.length) fail("conflict");
      return predecessor.releasedScopes;
    }

    const evidence = await this.coverageRecord(state,predecessor);
    const projection = await state.one("connector_activations",{ workspaceId: binding.workspaceId,id: predecessor.id,
      originId: predecessor.originId,status: "active",mode: "independent",githubEnrollment: fingerprint(evidence) });
    if (!projection) fail("conflict");
    const repositoryIds = projection.resources.map(resource => Number(resource.member.providerResourceId)).sort((a,b) => a-b);
    if (!repositoryIds.length || repositoryIds.some(id => !evidence.selected.includes(id))) fail("conflict");
    return [{ workspaceId: binding.workspaceId,repositoryIds }];
  }

  private async run<T>(who: Attribution, id: string, work: (state: IamState, actor: Attribution, row: GitHubSetup, authority: GitHubAuthorityBinding) => Promise<T>,
    terminal: boolean | "status" | "enrolled" = false, budget?: TransactionBudget) {
    const actor = actorOf(who), key = parse(internalId,id);
    const result = await this.runtime.transaction("github-onboarding", async tx => {
      this.assertCurrentOperation?.();
      const state = new IamState(tx, actor.organisationId), row = await state.one("github_connector_setups", { id: key });
      if (!row) fail("not_found");
      const recovery = terminal === true || (terminal === "status" && row.data.progress === "disabled");
      const enrolled = (terminal === "enrolled" || terminal === "status") && !!await this.enrolledProjection(state,row);
      const { deadline, authority } = await this.authorize(state, actor, row, recovery, enrolled);
      if (!recovery && row.data.progress === "disabled") fail("not_found");
      const value = await work(state, actor, row, authority);
      if (!(this.clock.now().getTime() < deadline)) fail("not_found");
      this.assertCurrentOperation?.();
      return { value, deadline };
    },"snapshot",budget);
    if (!(this.clock.now().getTime() < result.deadline)) fail("not_found");
    return result.value;
  }

  private exact(row: GitHubSetup, expected: Version) {
    if (row.data.setupRevision !== expected.setupRevision || row.data.accessRevision !== expected.accessRevision) fail("conflict");
  }

  private async change(state: IamState, actor: Attribution, row: GitHubSetup, action: string,
    changes: Partial<GitHubSetupStatus>, fields: Partial<Pick<GitHubSetup,"callback"|"reservation"|"releasedCredentialRevision"|"releasedScopes">> = {},
    updatedAt = this.clock.now().toISOString()) {
    const next = decode("github_connector_setups", { ...row, ...fields, data: { ...row.data, ...changes,
      setupRevision: row.data.setupRevision+1, updatedAt } });
    const result = await state.tx.collection("github_connector_setups").replaceOne({ organisationId: row.organisationId,
      id: row.id, "data.setupRevision": row.data.setupRevision }, next);
    if (!result.matchedCount) fail("conflict");
    await this.audit(state, actor, next, action);
    return next.data;
  }

  private async currentStatus(state: IamState, row: GitHubSetup, authority: GitHubAuthorityBinding) {
    if (row.data.progress === "verified_inactive") {
      if (await this.enrolledProjection(state,row)) {
        const credential = await state.one("connector_credentials",{ credentialId: row.ref.credentialId });
        if (!credential) fail("not_found");
        return { ...row.data, progress: credential.revokedAt !== null ? "disabled" as const :
          credential.activeVersion ? "activated" as const : "enrolled" as const };
      }
      try { await this.eligible(state,row,authority); }
      catch (error) {
        if (!(error instanceof PersistenceError) || !["conflict","not_found","invalid_record"].includes(error.code)) throw error;
        return { ...row.data, progress: "reverification_required" as const };
      }
    }
    return row.data;
  }
  status(actor: Attribution, id: string) {
    return this.run(actor,id,(state,_actor,row,authority) => this.currentStatus(state,row,authority),"status");
  }

  private async managementStatus(state: IamState, row: GitHubSetup, authority: GitHubAuthorityBinding): Promise<GitHubManagedStatus> {
    const current = await this.currentStatus(state,row,authority);
    const { id, ownership, authentication, installationId, selected, setupRevision, accessRevision, progress, createdAt, updatedAt } = current;
    const managed = ownership.type === "organisation";
    const key = { credentialId: row.ref.credentialId };
    const credential = await state.one("connector_credentials",key);
    const active = credential?.activeVersion ? await this.activeReceipt(state,row).catch(error => {
      if (error instanceof PersistenceError && error.code === "not_found") return null;
      throw error;
    }) : null;
    const coverage = await state.one("github_verified_coverage",{ id, accessRevision });
    const activeVersion = active ? await state.one("connector_credential_versions",{ ...key,"ref.versionId": active.ref.versionId }) : null;
    const expiresAt = activeVersion?.expiresAt ?? row.command.expiresAt;
    const policy = (await state.orgRow())?.connectorPolicy;
    const expired = expiresAt !== null && this.clock.now().getTime() >= expiresAt;
    const credentialStatus = credential?.revokedAt != null || progress === "disabled" ? "revoked" :
      expired ? "expired" : !credential?.activeVersion ? "pending" :
      active && activeVersion && active.verifiedProjection?.github?.configurationPin === this.enrollment.configurationPin &&
        policy && permitsCredential(policy,"github",authentication,!managed) &&
        (managed || this.clock.now().getTime() < active.createdAt + (policy.restrictions ?? defaultConnectorRestrictions).maxPersonalLifetimeMs)
        ? "active" : "unavailable";
    const hasCoverage = !!coverage && coverage.configurationPin === row.configurationPin &&
      coverage.credentialVersion === row.ref.versionId && coverage.setupRevision + 1 === setupRevision &&
      fingerprint(coverage.selected) === fingerprint(selected);
    const verifiedRepositoryIds = hasCoverage ? coverage.selected : [];
    const projectionRows = await state.tx.collection("connector_activations").page({
      organisationId: row.organisationId, id
    },{ workspaceId: 1 },101);
    const shareRows = managed ? await state.tx.collection("connector_shares").page({
      organisationId: row.organisationId, connectorId: id
    },{ workspaceId: 1 },101) : [];
    const projections = new Map(projectionRows.map(raw => {
      const item = decode("connector_activations",raw);
      return [item.workspaceId,item] as const;
    }));
    const shares = new Map(shareRows.map(raw => {
      const item = decode("connector_shares",raw);
      return [item.workspaceId,item] as const;
    }));
    const workspaces = [...new Set([...projections.keys(), ...shares.keys()])].sort();
    const scopes: GitHubManagedStatus["shares"] = [];
    for (const workspaceId of workspaces.slice(0,100)) {
      const projection = projections.get(workspaceId), share = shares.get(workspaceId);
      const workspace = await state.one("workspace_modes",{ workspaceId });
      const mode = managed ? "managed" : "independent";
      const repositoryIds = projection?.resources.map(r => Number(r.member.providerResourceId)).sort((a,b) => a-b) ?? [];
      const exact = projection?.originId === row.originId && projection.mode === mode && workspace?.mode === mode && workspace.status === "active" &&
        (managed || ownership.workspaceId === workspaceId) && !!coverage && hasCoverage &&
        projection.githubEnrollment === fingerprint(coverage) && repositoryIds.every(r => verifiedRepositoryIds.includes(r));
      const enrollmentMatches = !active || active.verifiedProjection?.github?.enrollment === projection?.githubEnrollment;
      const matchingShare = !managed || (share?.status === "active" &&
        fingerprint([...(share.githubRepositoryIds ?? [])].sort((a,b) => a-b)) === fingerprint(repositoryIds));
      const revoked = projection?.status === "retired" || share?.status === "revoked" || credentialStatus === "revoked";
      const valid = exact && enrollmentMatches && matchingShare && repositoryIds.length > 0;
      const covered = active ? repositoryIds.every(repositoryId => active.targets?.some(target =>
        target.providerResourceId === String(repositoryId) && target.region === null && target.capability === "read")) : false;
      scopes.push({ workspaceId, kind: managed ? "managed-share" : "independent-enrollment",
        revision: projection?.revision ?? share!.revision, shareRevision: share?.revision ?? null,
        status: revoked ? "revoked" : valid ? "active" : "unavailable",
        repositoryIds: !revoked && valid && (!active || covered) ? repositoryIds : [],
        usable: !revoked && valid && covered && credentialStatus === "active" });
    }
    const terminal = credential?.revokedAt != null && credential.activeVersion === null && credential.cleanup === "scheduled";
    const retainsCoverage = managed ? !!row.releasedScopes?.length : hasCoverage && projectionRows.length === 1 &&
      projections.get(ownership.workspaceId)?.status === "active";
    const replacementAvailable = terminal && retainsCoverage && !await state.one("github_connector_setups",{ replacesId: id });
    return { id, ownership, authentication, installationId, selected, setupRevision, accessRevision, progress, createdAt, updatedAt,
      expiresAt, credentialRevision: credential?.revision ?? null, credentialStatus, verifiedRepositoryIds,
      verifiedAt: active?.verifiedAt ? new Date(active.verifiedAt).toISOString() : hasCoverage ? coverage.verifiedAt : null,
      shares: scopes, sharesComplete: workspaces.length <= 100, replacesId: row.replacesId ?? null, replacementAvailable };
  }

  inspectManagement(actor: Attribution, id: string) {
    return this.run(actor,id,(state,_actor,row,authority) => this.managementStatus(state,row,authority),"status");
  }

  listManagement(who: Attribution, after?: string): Promise<GitHubManagementPage> {
    const actor = actorOf(who), config = this.enrollment;
    if (actor.organisationId !== config.organisationId ||
      (config.workspaceId !== null && (actor.workspaceId !== config.workspaceId || actor.principalId !== config.ownerId))) fail("not_found");
    return this.runtime.transaction("github-management-list",async tx => {
      const state = new IamState(tx,actor.organisationId);
      const account = await state.account({ id: actor.principalId });
      const session = await state.session({ id: actor.sessionId,userId: actor.principalId },this.clock.now());
      if (!account || !session || account.credential.credentialVersion !== session.credentialVersion) fail("not_found");
      if (config.workspaceId === null) {
        const organisation = await state.orgRow();
        if (!organisation || !this.permission.canManageOrganisation?.(account.user,organisation)) fail("not_found");
      } else if (!await state.one("iam_memberships",{ workspaceId: config.workspaceId, userId: actor.principalId, status: "active" })) {
        fail("not_found");
      }
      const rows = await tx.collection("github_connector_setups").page({ organisationId: config.organisationId,
        configurationId: config.configurationId, "data.ownership.type": config.workspaceId === null ? "organisation" : "workspace",
        ...(config.workspaceId && { "data.ownership.workspaceId": config.workspaceId, "data.createdBy": actor.principalId }),
        ...(after && { id: { $gt: after } }) },{ id: 1 },26);
      const setups: GitHubManagedStatus[] = [];
      for (const raw of rows.slice(0,25)) {
        const row = decode("github_connector_setups",raw);
        const enrolled = !!await this.enrolledProjection(state,row);
        try {
          const { authority } = await this.authorize(state,actor,row,row.data.progress === "disabled",enrolled);
          setups.push(await this.managementStatus(state,row,authority));
        } catch (error) {
          if (!(error instanceof PersistenceError) || error.code !== "not_found") throw error;
        }
      }
      if (!(this.clock.now().getTime() < Date.parse(session.expiresAt))) fail("not_found");
      return { setups, next: rows.length > 25 ? decode("github_connector_setups",rows[24]).id : null };
    });
  }

  initialManagementCandidate(actor: Attribution, version: Version, workspaceId: string) {
    return this.run(actor,version.id,async (state,_actor,row) => {
      this.exact(row,version);
      const projection = await state.one("connector_activations",{ id: row.id, originId: row.originId, workspaceId });
      if (projection?.status !== "active" || !projection.githubEnrollment) fail("not_found");
      return { id: row.id, workspaceId, operationId: row.command.operationId };
    },"enrolled");
  }

  /** All pending provider reads require the exact inactive canonical credential and installed version. */
  private async stored(state: IamState, row: GitHubSetup) {
    const key = { credentialId: row.ref.credentialId }, binding = githubSetupBinding(row);
    const credential = await state.one("connector_credentials", key);
    const op = await state.one("connector_credential_operations", { ...key, operationId: row.command.operationId });
    const version = await state.one("connector_credential_versions", { ...key, "ref.versionId": row.ref.versionId });
    if (fingerprint(versionReference(binding,row.command.operationId,this.provider)) !== fingerprint(row.ref) ||
      !credential || credential.activeVersion !== null || credential.revokedAt !== null || credential.revision !== 0 ||
      fingerprint(credential.binding) !== fingerprint(binding) || credential.initialOperation !== row.command.operationId ||
      credential.cleanup !== "none" || credential.createdBy !== row.data.createdBy ||
      op?.state !== "stored" || op.failure !== null || op.verifiedAt !== null || op.targets !== null ||
      op.verifiedProjection || op.authorityRevision !== null || op.dependencyRevision !== null ||
      op.original.principalId !== row.data.createdBy || op.original.sessionId !== row.creatorSessionId ||
      op.original.workspaceId !== (binding.workspaceId ?? row.organisationId) || fingerprint(op.ref) !== fingerprint(row.ref) || fingerprint(op.command) !== fingerprint(row.command) ||
      !version || version.operationId !== op.operationId || version.createdAt !== op.createdAt ||
      version.createdBy !== row.data.createdBy || fingerprint(version.ref) !== fingerprint(row.ref) || version.expiresAt !== row.command.expiresAt) fail("not_found");
    return op;
  }

  private enrolledProjection(state: IamState, row: GitHubSetup) {
    return state.one("connector_activations",{ id: row.id,originId: row.originId,githubEnrollment: { $exists: true } });
  }

  private async coverageRecord(state: IamState, row: GitHubSetup) {
    const evidence = await state.one("github_verified_coverage",{ id: row.id,accessRevision: row.data.accessRevision });
    if (row.data.progress !== "verified_inactive" || !evidence || evidence.credentialVersion !== row.ref.versionId ||
      evidence.configurationId !== row.configurationId || evidence.configurationPin !== row.configurationPin ||
      evidence.configurationRevision !== row.data.configurationRevision || evidence.setupRevision+1 !== row.data.setupRevision ||
      evidence.verifiedAt !== row.data.updatedAt || fingerprint(evidence.connection) !== fingerprint(row.connection) ||
      fingerprint([...evidence.selected].sort((a,b) => a-b)) !== fingerprint([...row.data.selected].sort((a,b) => a-b))) fail("conflict");
    return evidence;
  }

  private async activeReceipt(state: IamState, row: GitHubSetup) {
    const key = { credentialId: row.ref.credentialId };
    const credential = await state.one("connector_credentials",key);
    if (!credential || credential.revokedAt !== null || credential.initialOperation !== row.command.operationId ||
      fingerprint(credential.binding) !== fingerprint(githubSetupBinding(row))) fail("not_found");
    if (!credential.activeVersion) return null;
    const op = await state.one("connector_credential_operations",{ ...key,"ref.versionId": credential.activeVersion,state: "activated" });
    const version = await state.one("connector_credential_versions",{ ...key,"ref.versionId": credential.activeVersion });
    if (!op?.verifiedProjection?.github || !op.targets || version?.operationId !== op.operationId ||
      fingerprint(version.ref) !== fingerprint(op.ref) || op.verifiedProjection.github.namespacePin !== this.enrollment.namespacePin) fail("not_found");
    return op;
  }

  private async changeWorkspaceScope(state: IamState, actor: Attribution, row: GitHubSetup, workspace: Row<"workspace_modes">,
    scope: { projection: Projection; share: Share | null }, action: "connector:create" | "connector:share:update" | "connector:update") {
    const event = { id: this.ids.next("github-enrollment-audit"), organisationId: row.organisationId, workspaceId: workspace.workspaceId,
      actorId: actor.principalId, resourceId: row.id, resourceType: "connector" as const, action, outcome: "success" as const,
      requestId: row.operationId, timestamp: this.clock.now().toISOString(),
      metadata: { connectorAccessRevision: scope.projection.revision, connectorShareResourceCount: scope.share?.githubRepositoryIds?.length ?? 0 } };
    await advanceWorkspaceRevision(state.tx,workspace,"dependencyRevision",workspace.dependencyRevision);
    await state.change(event);
    await appendAudit(state.tx,event);
  }

  async enrollWorkspace(who: Attribution, raw: z.input<typeof githubWorkspaceEnrollment>) {
    const input = parse(githubWorkspaceEnrollment,raw);
    const ids = input.repositoryIds.sort((a,b) => a-b);
    const work = () => this.run(who,input.id,async (state,actor,row,authority) => {
      this.exact(row,input);
      const binding = githubSetupBinding(row), managed = binding.workspaceId === null;
      const workspace = await state.one("workspace_modes",{ workspaceId: input.workspaceId,status: "active",mode: managed ? "managed" : "independent" });
      if (!workspace || !await state.workspace(input.workspaceId) || (!managed && input.workspaceId !== binding.workspaceId)) fail("not_found");
      const evidence = await this.coverageRecord(state,row);
      const retained = row.replacementScopes?.find(scope => scope.workspaceId === input.workspaceId);
      if (ids.some(id => !evidence.selected.includes(id)) || (!managed && ids.length !== evidence.selected.length) ||
          (row.replacementScopes && (!retained || ids.some(id => !retained.repositoryIds.includes(id))))) fail("conflict");
      const enrollment = fingerprint(evidence);
      const tenant = { organisationId: row.organisationId,workspaceId: input.workspaceId };
      const projection = decode("connector_activations",{ schemaVersion: 1,...tenant,id: row.id,originId: row.originId,
        mode: workspace.mode,status: "active",revision: 1,githubEnrollment: enrollment,resources: resources(row.id,ids) });
      const share = managed ? decode("connector_shares",{ schemaVersion: 1,...tenant,id: row.id,connectorId: row.id,
        status: "active",revision: 1,githubRepositoryIds: ids }) : null;
      const previous = await state.one("connector_activations",{ ...tenant,id: row.id });
      const previousShare = await state.one("connector_shares",{ ...tenant,connectorId: row.id });
      if (previous || previousShare) {
        if (fingerprint(previous) !== fingerprint(projection) || fingerprint(previousShare) !== fingerprint(share)) fail("conflict");
        const active = await this.activeReceipt(state,row);
        if (active ? active.verifiedProjection?.github?.configurationPin !== this.enrollment.configurationPin :
          row.configurationPin !== this.enrollment.configurationPin) fail("conflict");
        return { connectorId: row.id,workspaceId: input.workspaceId,revision: 1,operationId: row.command.operationId };
      }
      const anchor = await this.enrolledProjection(state,row);
      if (anchor) {
        const active = await this.activeReceipt(state,row);
        if (!managed || anchor.githubEnrollment !== enrollment || active?.verifiedProjection?.github?.configurationPin !== this.enrollment.configurationPin ||
          !active.targets || ids.some(id => !active.targets!.some(target => target.providerResourceId === String(id)))) fail("conflict");
      } else {
        await this.eligible(state,row,authority);
      }
      await state.insert("connector_activations",projection);
      if (share) await state.insert("connector_shares",share);
      await this.changeWorkspaceScope(state,actor,row,workspace,{ projection,share },share ? "connector:share:update" : "connector:create");
      return { connectorId: row.id,workspaceId: input.workspaceId,revision: 1,operationId: row.command.operationId };
    },"enrolled");
    try { return await work(); }
    catch (error) {
      if (!(error instanceof PersistenceError) || !["duplicate","unknown_outcome"].includes(error.code)) throw error;
      return work();
    }
  }

  restrictWorkspace(who: Attribution, raw: z.input<typeof githubWorkspaceScope>) {
    const input = parse(githubWorkspaceScope,raw), ids = input.repositoryIds.sort((a,b) => a-b);
    return this.run(who,input.id,async (state,actor,row) => {
      const managed = githubSetupBinding(row).workspaceId === null;
      if (!managed && input.workspaceId !== actor.workspaceId) fail("not_found");
      const tenant = { workspaceId: input.workspaceId }, mode = managed ? "managed" : "independent";
      const workspace = await state.one("workspace_modes",{ ...tenant,mode,status: "active" });
      const current = await state.one("connector_activations",{ ...tenant,id: row.id,originId: row.originId,mode });
      const share = managed ? await state.one("connector_shares",{ ...tenant,connectorId: row.id }) : null;
      const selected = current?.status === "retired" ? [] : current?.resources.map(r => Number(r.member.providerResourceId)) ?? [];
      if (!workspace || !current?.githubEnrollment || (managed && !share?.githubRepositoryIds)) fail("not_found");
      if (current.revision === input.expectedRevision+1 && fingerprint(selected) === fingerprint(ids)) return current.revision;
      if (current.revision !== input.expectedRevision || current.status !== "active" ||
        ids.some(id => !selected.includes(id) || (share && !share.githubRepositoryIds!.includes(id)))) fail("conflict");
      if (fingerprint(selected) === fingerprint(ids)) return current.revision;
      const projection = decode("connector_activations",{ ...current,revision: current.revision+1,status: ids.length ? "active" : "retired",
        resources: ids.length ? resources(row.id,ids) : current.resources });
      const narrowed = share && decode("connector_shares",{ ...share,revision: share.revision+1,status: ids.length ? "active" : "revoked",
        githubRepositoryIds: ids });
      const replace = async (name: "connector_activations" | "connector_shares", old: Projection | Share, updated: Projection | Share) => {
        const result = await state.tx.collection(name).replaceOne({ ...tenant,organisationId: row.organisationId,id: old.id,revision: old.revision },updated);
        if (!result.matchedCount) fail("conflict");
      };
      await replace("connector_activations",current,projection);
      if (share && narrowed) await replace("connector_shares",share,narrowed);
      await this.changeWorkspaceScope(state,actor,row,workspace,{ projection,share: narrowed },share ? "connector:share:update" : "connector:update");
      return projection.revision;
    },"enrolled");
  }

  candidate(who: Attribution, raw: z.input<typeof githubCredentialCandidate>, { retiring = false,budget }:
    { retiring?: boolean; budget?: TransactionBudget } = {}) {
    const input = parse(githubCredentialCandidate,raw);
    return this.run(who,input.id,async (state,actor,row) => {
      const binding = githubSetupBinding(row), managed = binding.workspaceId === null;
      const evidence = await this.coverageRecord(state,row), enrollment = fingerprint(evidence);
      const projection = await state.one("connector_activations",{ workspaceId: input.workspaceId,id: row.id,originId: row.originId,githubEnrollment: enrollment });
      const namespacePin = this.enrollment.namespacePin;
      if (!namespacePin || !projection || actor.workspaceId !== input.workspaceId ||
        (!managed && (binding.workspaceId !== input.workspaceId || binding.ownerId !== actor.principalId))) fail("not_found");
      const active = retiring ? null : await this.activeReceipt(state,row);
      if (!retiring && (projection.status !== "active" || (!active && (row.configurationPin !== this.enrollment.configurationPin ||
        input.operationId !== row.command.operationId)))) fail("conflict");
      if (!retiring && active) await assertGitHubConfiguration(state,row.ref.credentialId,active.ref.versionId,this.enrollment.configurationPin);
      const targets = managed ? evidence.targets : projection.resources.map(r => readTarget(Number(r.member.providerResourceId)));
      const initial = !retiring && input.operationId === row.command.operationId ?
        await state.one("connector_credential_operations",{ credentialId: row.ref.credentialId,operationId: input.operationId }) : null;
      if (!retiring && input.operationId === row.command.operationId &&
        (!initial || fingerprint(initial.ref) !== fingerprint(row.ref) || fingerprint(initial.command) !== fingerprint(row.command) ||
          initial.original.principalId !== row.data.createdBy || initial.original.sessionId !== row.creatorSessionId ||
          initial.original.workspaceId !== (binding.workspaceId ?? row.organisationId) ||
          evidence.admissionDigest !== admissionDigest(row,initial.proof))) fail("conflict");
      return { binding, targets, initialOperation: row.command.operationId, expectedProof: initial?.proof,
        pin: { configurationPin: this.enrollment.configurationPin, namespacePin, enrollment } };
    },retiring ? true : "enrolled",budget);
  }

  /** Release only a terminal, canonically cleaned Managed installation for fresh onboarding. */
  async releaseManagedInstallation(who: Attribution, raw: z.input<typeof githubInstallationRelease>) {
    const input = parse(githubInstallationRelease,raw);
    const release = () => this.run(who,input.id,async (state,actor,row) => {
      if (row.connection.authentication !== "github-installation") fail("not_found");
      if (row.releasedCredentialRevision === input.credentialRevision && row.data.setupRevision === input.setupRevision+1 &&
        row.data.accessRevision === input.accessRevision+1) return row.data;
      this.exact(row,input);
      const evidence = await this.coverageRecord(state,row);
      const credential = await state.one("connector_credentials",{ credentialId: row.ref.credentialId });
      if (!credential || credential.revokedAt === null || credential.activeVersion !== null || credential.cleanup !== "scheduled" ||
        credential.revision !== input.credentialRevision || credential.initialOperation !== row.command.operationId ||
        fingerprint(credential.binding) !== fingerprint(githubSetupBinding(row)) ||
        (await this.enrolledProjection(state,row))?.githubEnrollment !== fingerprint(evidence)) fail("conflict");
      const projections = state.tx.collection("connector_activations"), shares = state.tx.collection("connector_shares");
      const projection = { organisationId: row.organisationId,id: row.id,originId: row.originId,status: { $ne: "retired" },
        githubEnrollment: fingerprint(evidence) };
      const share = { organisationId: row.organisationId,connectorId: row.id,status: { $ne: "revoked" },githubRepositoryIds: { $exists: true } };
      const scopedRows = await projections.page(projection,{ workspaceId: 1 },101);
      if (scopedRows.length > 100) fail("conflict");
      const releasedScopes: NonNullable<GitHubSetup["releasedScopes"]> = [];
      for (const raw of scopedRows) {
        const current = decode("connector_activations",raw);
        const currentShare = await state.one("connector_shares",{ ...share,workspaceId: current.workspaceId });
        const ids = current.resources.map(resource => Number(resource.member.providerResourceId)).sort((a,b) => a-b);
        if (current.status !== "active" || current.mode !== "managed" || currentShare?.status !== "active" ||
            fingerprint(ids) !== fingerprint([...(currentShare.githubRepositoryIds ?? [])].sort((a,b) => a-b)) ||
            ids.some(id => !evidence.selected.includes(id))) fail("conflict");
        releasedScopes.push({ workspaceId: current.workspaceId,repositoryIds: ids });
      }
      await projections.updateMany({ ...projection,revision: { $lt: Number.MAX_SAFE_INTEGER } },{ $set: { status: "retired" },$inc: { revision: 1 } });
      await shares.updateMany({ ...share,revision: { $lt: Number.MAX_SAFE_INTEGER } },{ $set: { status: "revoked" },$inc: { revision: 1 } });
      if (await projections.findOne(projection) || await shares.findOne(share)) fail("conflict");
      const event = { id: this.ids.next("github-installation-release"),organisationId: row.organisationId,workspaceId: null,
        actorId: actor.principalId,resourceId: row.id,resourceType: "connector" as const,action: "connector:disable" as const,
        outcome: "success" as const,requestId: row.operationId,timestamp: this.clock.now().toISOString(),metadata: {} };
      await state.change(event);
      await appendAudit(state.tx,event);
      return this.change(state,actor,row,"installation-released",{ progress: "disabled",accessRevision: row.data.accessRevision+1 },
        { releasedCredentialRevision: input.credentialRevision,releasedScopes,reservation: fingerprint(["disabled",row.organisationId,row.id]) });
    },true);
    try { return await release(); }
    catch (error) {
      if (!(error instanceof PersistenceError) || error.code !== "unknown_outcome") throw error;
      return release();
    }
  }

  load(actor: Attribution, expected: Version, intent: "material"|"retire") {
    const key = parse(githubSetupVersion, expected);
    return this.run(actor, key.id, async (state,_actor,row) => {
      this.exact(row,key);
      if (intent === "retire") {
        if (row.data.progress !== "disabled" || row.releasedCredentialRevision !== undefined ||
          row.configurationPin !== this.enrollment.configurationPin) fail("not_found");
      } else if (row.data.progress !== "awaiting_material") fail("conflict");
      return row;
    }, intent === "retire");
  }

  // An acknowledgement can be lost after the setup transaction commits. Only the same protected submission may replay.
  submission(actor: Attribution, expected: Version) {
    return this.run(actor,expected.id,async (_state,_actor,row) => {
      if (row.data.progress === "awaiting_material") this.exact(row,expected);
      else {
        const storedProgress = row.connection.authentication === "github-installation" ? "awaiting_callback" : "selecting";
        if (row.data.progress !== storedProgress || row.data.setupRevision !== expected.setupRevision+1 ||
          row.data.accessRevision !== expected.accessRevision) fail("conflict");
      }
      return row;
    });
  }

  confirmSubmission(actor: Attribution, observed: GitHubSetup, receiptKey: Uint8Array, material: SecretMaterial) {
    return this.run(actor,observed.id,async (state,_actor,row) => {
      this.exact(row,observed.data);
      const op = await this.stored(state,row);
      if (!matchesResubmissionProof(receiptKey,row.ref,material,op.proof)) fail("conflict");
      return row.data;
    });
  }

  hasAdmission(actor: Attribution, expected: Version) {
    return this.run(actor,expected.id,async (state,_actor,row) => {
      this.exact(row,expected);
      return !!await state.one("connector_credential_operations",{ credentialId: row.ref.credentialId,operationId: row.command.operationId });
    });
  }

  finishStorage(actor: Attribution, expected: Version) {
    return this.run(actor, expected.id, async (state,who,row) => {
      this.exact(row,expected);
      if (row.data.progress !== "awaiting_material") fail("conflict");
      await this.stored(state,row);
      return this.change(state,who,row,"stored",{ progress: row.connection.authentication === "github-installation" ? "awaiting_callback" : "selecting" });
    });
  }

  issueCallback(actor: Attribution, expected: Version, hash: string) {
    return this.run(actor, expected.id, async (state,who,row) => {
      this.exact(row,expected);
      if (row.data.progress !== "awaiting_callback") fail("conflict");
      await this.stored(state,row);
      return this.change(state,who,row,"correlation-issued",{}, { callback: { hash, principalId: who.principalId,
        sessionId: who.sessionId, expiresAt: this.clock.now().getTime()+600_000, revision: row.data.setupRevision+1, consumedAt: null } });
    });
  }

  private correlation(row: GitHubSetup, who: Attribution, input: Callback) {
    const c = row.callback;
    if (!c || c.hash !== fingerprint(input.state) || c.sessionId !== who.sessionId || c.principalId !== who.principalId ||
      this.clock.now().getTime() >= c.expiresAt || row.connection.authentication !== "github-installation" ||
      row.connection.installationId !== input.installationId) fail("not_found");
    if (c.consumedAt === null && (c.revision !== row.data.setupRevision || row.data.progress !== "awaiting_callback")) fail("conflict");
    return c;
  }

  callbackStatus(actor: Attribution, input: Callback) {
    return this.run(actor, input.id, async (state,who,row,authority) => {
      this.correlation(row,who,input);
      if (row.data.progress === "verified_inactive") return this.currentStatus(state,row,authority);
      await this.stored(state,row);
      return row.data;
    });
  }

  admit(actor: Attribution, expected: Version, intent: Observation): Promise<VerificationContext> {
    return this.run(actor,expected.id,async (state,who,row,authority) => {
      this.exact(row,expected);
      if (intent.operation === "bind-installation") {
        if (this.correlation(row,who,intent.claim).consumedAt !== null) fail("conflict");
      } else if (intent.operation === "verify-repositories") {
        if (row.data.progress !== "selecting" || !row.data.selected.length) fail("conflict");
      } else if (!["selecting","verified_inactive"].includes(row.data.progress)) fail("conflict");
      const { proof } = await this.stored(state,row);
      return { actor: who, row, intent, authority, proof };
    });
  }

  checkMaterial(context: VerificationContext, receiptKey: Uint8Array, material: SecretMaterial) {
    if (!matchesResubmissionProof(receiptKey,context.row.ref,material,context.proof)) fail("conflict");
  }

  private current<T>(context: VerificationContext, work: (state: IamState, row: GitHubSetup) => Promise<T>) {
    return this.run(context.actor,context.row.id,async (state,who,row,authority) => {
      if (fingerprint(row) !== fingerprint(context.row) || fingerprint(authority) !== fingerprint(context.authority)) fail("conflict");
      if (context.intent.operation === "bind-installation") this.correlation(row,who,context.intent.claim);
      const op = await this.stored(state,row);
      if (!sameProof(op.proof,context.proof)) fail("conflict");
      return work(state,row);
    });
  }
  assertCurrent(context: VerificationContext) {
    return this.current(context,async () => {});
  }
  consumeCallback(context: VerificationContext) {
    return this.current(context,async (state,row) => {
      if (context.intent.operation !== "bind-installation") fail("conflict");
      const correlation = this.correlation(row,context.actor,context.intent.claim);
      return this.change(state,context.actor,row,"installation-bound",
        { progress: "selecting",installationId: context.intent.claim.installationId },
        { callback: { ...correlation,consumedAt: this.clock.now().toISOString() } });
    });
  }

  async select(actor: Attribution, raw: z.input<typeof githubSelection>) {
    const input = parse(githubSelection,raw);
    return this.run(actor,input.id,async (state,who,row) => {
      this.exact(row,input);
      if (!["selecting","verified_inactive"].includes(row.data.progress)) fail("conflict");
      if (row.replacementScopes && input.repositoryIds.some(id =>
          !row.replacementScopes!.some(scope => scope.repositoryIds.includes(id)))) fail("conflict");
      if (await this.enrolledProjection(state,row)) fail("conflict");
      await this.stored(state,row);
      return this.change(state,who,row,"selected",{ selected: input.repositoryIds.sort((a,b) => a-b),
        progress: "selecting", accessRevision: row.data.accessRevision+1 });
    });
  }

  recordDiscovery(context: VerificationContext) {
    return this.current(context,async (state,row) => {
      if (context.intent.operation !== "discover-repositories") fail("conflict");
      await this.audit(state,context.actor,row,"discovered");
    });
  }

  private async eligible(state: IamState, row: GitHubSetup, authority: GitHubAuthorityBinding) {
    if (row.data.progress !== "verified_inactive") fail("not_found");
    const op = await this.stored(state,row);
    const evidence = await this.coverageRecord(state,row);
    if (evidence.admissionDigest !== admissionDigest(row,op.proof) || fingerprint(evidence.authority) !== fingerprint(authority)) fail("conflict");
    return { accessRevision: evidence.accessRevision, verifiedAt: evidence.verifiedAt, targets: evidence.targets };
  }

  coverage(actor: Attribution, expected: Version) {
    return this.run(actor,expected.id,async (state,_actor,row,authority) => {
      this.exact(row,expected);
      return this.eligible(state,row,authority);
    });
  }

  recordVerification(context: VerificationContext, targets: ConnectorTarget[]) {
    return this.current(context,async (state,row) => {
      if (context.intent.operation !== "verify-repositories" || row.data.progress !== "selecting") fail("conflict");
      const verifiedAt = this.clock.now().toISOString();
      await state.insert("github_verified_coverage", { schemaVersion: 1, organisationId: row.organisationId,
        id: row.id, configurationId: row.configurationId, configurationPin: row.configurationPin, connection: row.connection,
        configurationRevision: row.data.configurationRevision, accessRevision: row.data.accessRevision, setupRevision: row.data.setupRevision,
        authority: context.authority, admissionDigest: admissionDigest(row,context.proof),
        credentialVersion: row.ref.versionId, selected: row.data.selected, targets, verifiedAt });
      return this.change(state,context.actor,row,"verified",{ progress: "verified_inactive" },{},verifiedAt);
    });
  }

  abandon(actor: Attribution, expected: Version) {
    return this.run(actor,expected.id,async (state,who,row) => {
      this.exact(row,expected);
      if (row.data.progress === "disabled") return row.data;
      if (await this.enrolledProjection(state,row)) fail("conflict");
      const key = { organisationId: row.organisationId,credentialId: row.ref.credentialId };
      const credential = await state.one("connector_credentials", key);
      if (credential) {
        const result = await state.tx.collection("connector_credentials").updateOne({ ...key,initialOperation: row.command.operationId,
          revision: 0,activeVersion: null,revokedAt: null },{ $inc: { revision: 1 },$set: { revokedAt: this.clock.now().getTime(),cleanup: "due" } });
        if (!result.modifiedCount) fail("conflict");
      }
      return this.change(state,who,row,"abandoned",{ progress: "disabled", accessRevision: row.data.accessRevision+1 },
        { reservation: fingerprint(["disabled",row.organisationId,row.id]) });
    },true);
  }
}
