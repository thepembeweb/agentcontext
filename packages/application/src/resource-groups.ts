import { groupLimits, memberKey, validGroupMembership, type EligibleMember, type GroupMember, type ResourceGroup } from "@agentcontext/domain";
import type { AuthorisationService, AuthorisationWriteProof, Clock, IdGenerator, ResourceGroupRepository, WorkspaceDirectory } from "@agentcontext/ports";
import type { AuditService } from "./audit";
import type { AwsConnectorService } from "./aws-connectors";
import type { SourceService } from "./sources";
import type { ConnectorGovernance } from "./connector-governance";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";

type Change = { generation: number } & (
  { operation: "create"; name: string; description: string; members: GroupMember[] } |
  { operation: "archive"; groupId: string; expectedRevision: number } |
  { operation: "edit"; groupId: string; expectedRevision: number; name: string; description: string; add: GroupMember[]; remove: GroupMember[]; discardUnavailable: boolean });
export interface GroupDependencies {
  repo: ResourceGroupRepository; workspaces: WorkspaceDirectory; iam: AuthorisationService; audit: AuditService; ids: IdGenerator; clock: Clock;
  aws: AwsConnectorService; sources: SourceService; governance: ConnectorGovernance; generation: number;
  current(proof: AuthorisationWriteProof): boolean; stamp(): number; generationCurrent(): boolean;
}
export class ResourceGroups {
  constructor(private readonly d: GroupDependencies) {}
  async inventory(actor: RequestActor, ws: string, session: () => boolean) {
    const stamp = this.d.stamp();
    await this.d.iam.requireResourceScope({ ...actor, workspaceId: ws, action: "connector:read" });
    const workspace = await this.d.workspaces.findById(ws);
    if (!workspace || workspace.organisationId !== actor.organisationId || workspace.status !== "active") throw new PlatformNotFoundError("Workspace unavailable");
    const [reader, manager] = await Promise.all([
      this.d.iam.evaluateWithValidity({ ...actor, workspaceId: ws, action: "connector:read" }),
      this.d.iam.evaluateWithValidity({ ...actor, workspaceId: ws, action: "connector:update" })]);
    if (!reader.decision.allowed) throw new PlatformNotFoundError("Workspace unavailable");
    const choices: EligibleMember[] = [];
    if (workspace.type === "agent") {
      for (const connector of await this.d.aws.discover(actor, ws)) for (const r of connector.resources) {
        choices.push({ member: { connectorId: connector.id, provider: "aws", kind: "lambda-function", region: r.region, providerResourceId: r.providerResourceId },
          name: r.providerResourceId.split(":").at(-1)!, connectorName: connector.name, capabilities: r.capabilities });
      }
      for (const c of await this.d.sources.listGitHubRepositories(actor, ws)) for (const r of c.resources) {
        if (r.kind === "repository") choices.push({ member: { connectorId: c.id, provider: "github",
          kind: "repository", region: null, providerResourceId: r.providerResourceId }, connectorName: c.name,
          name: r.name, capabilities: ["read"] });
      }
    } else {
      for (const c of await this.d.sources.listConnectors(actor, ws)) for (const r of c.resources) {
        if (r.providerResourceId.includes("://")) continue;
        const base = { connectorId: c.id, providerResourceId: r.providerResourceId, region: null };
        const member: GroupMember | null = c.provider === "github" && r.kind === "repository" ? { ...base, provider: c.provider, kind: r.kind } :
          c.provider === "jira" && r.kind === "project" ? { ...base, provider: c.provider, kind: r.kind } :
          c.provider === "confluence" && (r.kind === "space" || r.kind === "page" || r.kind === "page-tree") ? { ...base, provider: c.provider, kind: r.kind } : null;
        if (member) choices.push({ member, connectorName: c.name, name: r.name, capabilities: r.capabilities });
      }
    }
    if (choices.length > groupLimits.choices) throw new PlatformConflictError("Resource selection exceeds the supported library limit");
    const contexts = new Map(await Promise.all([...new Set(choices.map(r => r.member.connectorId))].map(async id =>
      [id, await this.d.governance.prepare(actor, ws, id)] as const)));
    const current = () => session() && this.d.generationCurrent() && stamp === this.d.stamp() && this.d.current(reader) &&
      (!manager.decision.allowed || this.d.current(manager)) && choices.every(({ member, capabilities }) => {
        const ctx = contexts.get(member.connectorId);
        return !!ctx && capabilities.every(capability => ctx.validity({ ...member, capability, purpose: "interactive" }) !== null);
      });
    if (!current()) throw new PlatformConflictError("Connector access changed");
    return { choices, canManage: manager.decision.allowed, current, workspace };
  }
  async library(actor: RequestActor, ws: string, session: () => boolean) {
    const ctx = await this.inventory(actor, ws, session);
    const visible = new Map(ctx.choices.map(row => [memberKey(row.member), row]));
    const groups = this.d.repo.list(ws).map(g => ({ ...g, members: g.members.flatMap(m => visible.get(memberKey(m)) ?? []) }));
    return { current: ctx.current, data: { generation: this.d.generation, groups, canManage: ctx.canManage, choices: ctx.choices } };
  }
  async change(actor: RequestActor, ws: string, input: Change, session: () => boolean) {
    const ctx = await this.inventory(actor, ws, session);
    if (!ctx.canManage) throw new PlatformNotFoundError("Group unavailable");
    if (input.generation !== this.d.generation) throw new PlatformConflictError("Scenario changed");
    const now = this.d.clock.now().toISOString();
    let group: ResourceGroup;
    if (input.operation === "create") {
      group = { id: this.d.ids.next("resource-group"), workspaceId: ws, organisationId: actor.organisationId, createdBy: actor.principalId, createdAt: now,
        updatedAt: now, revision: 1, status: "active", name: input.name, description: input.description, members: [] };
    } else {
      const old = this.d.repo.list(ws).find(g => g.id === input.groupId);
      if (!old) throw new PlatformNotFoundError("Group unavailable");
      if (old.revision !== input.expectedRevision || old.status !== "active") throw new PlatformConflictError("Group changed");
      group = { ...old, revision: old.revision + 1, updatedAt: now };
    }
    if (input.operation === "archive") group.status = "archived";
    else {
      const visible = new Set(ctx.choices.map(row => memberKey(row.member)));
      const add = input.operation === "create" ? input.members : input.add;
      const remove = new Set(input.operation === "edit" ? input.remove.map(memberKey) : []);
      const existing = group.members.map(memberKey);
      if (add.some(m => !visible.has(memberKey(m)) || existing.includes(memberKey(m))) ||
          [...remove].some(k => !visible.has(k) || !existing.includes(k))) throw new PlatformInvalidInputError("Selection unavailable");
      group.members = [...group.members.filter(m => !remove.has(memberKey(m)) &&
        (input.operation !== "edit" || !input.discardUnavailable || visible.has(memberKey(m)))), ...add];
      if (!validGroupMembership(group.members)) throw new PlatformInvalidInputError("Invalid Resource Group membership");
      group.name = input.name; group.description = input.description;
    }
    const event = this.d.audit.createEvent({ ...actor, actorId: actor.principalId, workspaceId: ws, resourceType: "workspace", resourceId: ws,
      action: `resource-group:${input.operation}`, outcome: "success", metadata: { correlationId: group.id, connectorAccessRevision: group.revision } });
    if (!await this.d.repo.save(group, event, ctx.current)) throw new PlatformConflictError("Group changed");
    return this.library(actor, ws, session);
  }
}
