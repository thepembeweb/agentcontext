import { isJiraCreate, jiraCreate, jiraProjectId, maxWorkspaceToolPolicies, type ToolPermissionPolicy, type ToolPolicyInput, type ToolDefinition } from "@agentcontext/domain";
import type { AccountRepository, AuthorisationService, AuthorisationWriteProof, Clock, IdGenerator, ManagementRepository,
  MembershipRepository, ToolPolicyRepository, WorkspaceDirectory } from "@agentcontext/ports";
import type { AuditService } from "./audit";
import type { AwsConnectorService } from "./aws-connectors";
import { AuthenticationError } from "./authentication";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";
import type { ExecutionDecoder } from "./execution-service";

interface Dependencies {
  repository: ToolPolicyRepository;
  definitions: ManagementRepository;
  supports(tool: ToolDefinition): boolean;
  workspaces: WorkspaceDirectory;
  accounts: AccountRepository;
  memberships: MembershipRepository;
  iam: AuthorisationService;
  aws: AwsConnectorService;
  jiraConnectorId?: string;
  jiraProjects?(ws: string, connector: string): Promise<readonly string[]>;
  audit: AuditService;
  ids: IdGenerator;
  clock: Clock;
  now(time: number): number;
  current(proof: AuthorisationWriteProof, time: number): boolean;
  generationCurrent(): boolean;
  stamp(): string;
  input: ExecutionDecoder<ToolPolicyInput>;
}

const unavailable = () => new PlatformNotFoundError("Policy or selector unavailable");
const conflict = () => new PlatformConflictError("Policy revision or authority changed");
export class ToolPolicyManagement {
  constructor(private readonly d: Dependencies) {}

  private async access(actor: RequestActor, ws: string, session: () => boolean) {
    if (!session()) throw new AuthenticationError();
    let selectorStamp: string | undefined;
    const proofs = [await this.d.iam.requireForWrite({ ...actor, workspaceId: ws, action: "permission:manage" })];
    const workspace = await this.d.workspaces.findById(ws);
    if (workspace?.type !== "agent" || workspace.organisationId !== actor.organisationId || workspace.status !== "active") throw unavailable();
    const now = () => this.d.now(this.d.clock.now().getTime());
    const current = () => {
      const time = now();
      return session() && this.d.generationCurrent() && (selectorStamp === undefined || selectorStamp === this.d.stamp()) && proofs.every(p => this.d.current(p, time));
    };
    const visible = async (input: Pick<ToolPolicyInput, "tool" | "subject" | "scope" | "agentProfileId">) => {
      selectorStamp ??= this.d.stamp();
      const allow = async (type: "agent" | "tool" | "connector", id: string) => {
        const result = await this.d.iam.evaluateWithValidity({ ...actor, workspaceId: ws, action: `${type}:read`,
          resource: { type, id, workspaceId: ws } });
        proofs.push(result);
        return result.decision.allowed;
      };
      const { subject, tool, scope } = input;
      if (subject.kind === "user") {
        const account = await this.d.accounts.findById(subject.userId);
        const member = await this.d.memberships.findByWorkspaceAndUser(ws, subject.userId);
        if (account?.user.organisationId !== actor.organisationId || account.user.status !== "active" || member?.status !== "active") return false;
      }
      const versions = this.d.definitions.catalog().tools.filter(t => t.id === tool.id &&
        (tool.kind === "family" || t.version === tool.version) && this.d.supports(t));
      if (!versions.length || !await allow("tool", tool.id)) return false;
      if (input.agentProfileId !== null) {
        const profile = await this.d.definitions.findProfile(ws, input.agentProfileId);
        if (profile?.organisationId !== actor.organisationId || !await allow("agent", profile.id)) return false;
      }
      if (scope.kind === "any") return true;
      if (scope.kind === "jira-project" || (scope.kind === "connector" && versions.every(t => t.connectorRequirement?.providerId === "jira"))) {
        if (!versions.every(t => isJiraCreate(t)) || !await allow("connector",scope.connectorId)) return false;
        const projects = await this.d.jiraProjects?.(ws,scope.connectorId) ?? [];
        return scope.kind === "connector" ? projects.length > 0 : projects.includes(jiraProjectId(scope.projectKey));
      }
      if (!versions.every(t => t.connectorRequirement?.providerId === "aws" &&
          (scope.kind === "connector" || t.connectorRequirement.capabilities.includes(scope.capability)))) return false;
      if (!await allow("connector", scope.connectorId)) return false;
      const found = (await this.d.aws.discover(actor, ws)).find(c => c.id === scope.connectorId);
      if (!found) return false;
      if (scope.kind === "connector") return versions.some(t => found.resources.some(r =>
        t.connectorRequirement!.capabilities.every(capability => r.capabilities.some(c => c === capability))));
      return found.resources.some(r => r.providerResourceId === scope.resourceId && r.region === scope.region && r.capabilities.includes(scope.capability));
    };
    return { current, visible, now };
  }

  private async inspect(actor: RequestActor, ws: string, session: () => boolean) {
    const access = await this.access(actor, ws, session);
    const epoch = this.d.repository.epoch(actor.organisationId, ws);
    const details = [], summaries = [];
    for (const row of this.d.repository.policies(actor.organisationId, ws)) {
      const selectorsAvailable = await access.visible(row);
      if (selectorsAvailable) details.push(row);
      summaries.push({ id: row.id, revision: row.revision, status: row.status, effect: row.effect, selectorsAvailable });
    }
    const current = () => access.current() && epoch === this.d.repository.epoch(actor.organisationId, ws);
    if (!current()) throw conflict();
    return { details, summaries, current };
  }

  async list(actor: RequestActor, ws: string, session: () => boolean) {
    const { details, current } = await this.inspect(actor, ws, session);
    return { data: details, current };
  }

  async listJiraScopes(actor: RequestActor, ws: string, session: () => boolean) {
    const access = await this.access(actor, ws, session);
    const connectorId = this.d.jiraConnectorId;
    const projects = connectorId && await this.d.jiraProjects?.(ws, connectorId);
    const data = [];
    if (connectorId && projects) {
      for (const resource of projects) {
        const scope = { kind: "jira-project" as const, connectorId, projectKey: resource.slice("project-".length).toUpperCase(), capability: jiraCreate.capability };
        if (await access.visible({ tool: { kind: "exact", ...jiraCreate.tool }, subject: { kind: "members" }, agentProfileId: null, scope })) data.push(scope);
      }
    }
    if (!access.current()) throw conflict();
    return { data, current: access.current };
  }

  async listLifecycle(actor: RequestActor, ws: string, session: () => boolean) {
    const { summaries, current } = await this.inspect(actor, ws, session);
    return { data: summaries, current };
  }

  async retire(actor: RequestActor, ws: string, id: string, expectedRevision: number, session: () => boolean) {
    const access = await this.access(actor, ws, session);
    const org = actor.organisationId;
    const epoch = this.d.repository.epoch(org, ws);
    const row = this.d.repository.policies(org, ws).find(policy => policy.id === id);
    if (!row) throw unavailable();
    if (row.revision !== expectedRevision) throw conflict();
    const revision = expectedRevision + 1;
    if (!Number.isSafeInteger(revision) || !Number.isSafeInteger(epoch + 1)) throw new PlatformConflictError("Policy revision exhausted");
    const receipt = { id, revision, status: "retired" as const };
    const audit = this.d.audit.createEvent({ organisationId: org, workspaceId: ws, resourceType: "tool-policy", resourceId: id,
      actorId: actor.principalId, requestId: actor.requestId, action: "tool-policy:retire", outcome: "success",
      metadata: { policyEpoch: epoch + 1, policyRevision: revision, policyEffect: row.effect } });
    if (!await this.d.repository.commit({ ...receipt, organisationId: org, workspaceId: ws }, epoch, expectedRevision, audit, access.current)) {
      if (!session()) throw new AuthenticationError();
      throw conflict();
    }
    return { data: receipt, current: access.current };
  }

  async save(actor: RequestActor, ws: string, raw: unknown, session: () => boolean,
    edit?: { id: string; expectedRevision: number }) {
    const access = await this.access(actor, ws, session);
    const checked = this.d.input.safeParse(raw);
    if (!checked.success) throw new PlatformInvalidInputError("Invalid policy configuration");
    const input = checked.data;
    const epoch = this.d.repository.epoch(actor.organisationId, ws);
    const rows = this.d.repository.policies(actor.organisationId, ws);
    const prior = edit && rows.find(row => row.id === edit.id);
    if (edit && (!prior || !await access.visible(prior))) throw unavailable();
    if (edit && edit.expectedRevision !== prior?.revision) throw conflict();
    if (!await access.visible(input)) throw unavailable();
    const revision = (prior?.revision ?? 0) + 1;
    if (!Number.isSafeInteger(revision) || !Number.isSafeInteger(epoch + 1)) throw new PlatformConflictError("Policy revision exhausted");
    if (!prior && rows.length >= maxWorkspaceToolPolicies) throw new PlatformConflictError("Workspace policy capacity reached");
    const timestamp = new Date(access.now()).toISOString();
    const policy: ToolPermissionPolicy = { ...input, id: prior?.id ?? this.d.ids.next("tool-policy"), workspaceId: ws,
      organisationId: actor.organisationId, revision, createdBy: prior?.createdBy ?? actor.principalId,
      createdAt: prior?.createdAt ?? timestamp, updatedBy: actor.principalId, updatedAt: timestamp };
    const action = !prior ? "tool-policy:create" : prior.status === policy.status ? "tool-policy:update" :
      policy.status === "disabled" ? "tool-policy:disable" : "tool-policy:enable";
    const event = this.d.audit.createEvent({ ...actor, actorId: actor.principalId, workspaceId: ws, resourceId: policy.id,
      resourceType: "tool-policy", requestId: actor.requestId, outcome: "success", action,
      metadata: { policyRevision: revision, policyEpoch: epoch + 1, policyEffect: input.effect,
        toolId: input.tool.id, ...(input.tool.kind === "exact" && { toolVersion: input.tool.version }) } });
    if (!await this.d.repository.commit(policy, epoch, revision - 1, event, access.current)) {
      if (!session()) throw new AuthenticationError();
      throw conflict();
    }
    return { data: policy, current: () => access.current() && this.d.repository.epoch(actor.organisationId, ws) === epoch + 1 };
  }
}
