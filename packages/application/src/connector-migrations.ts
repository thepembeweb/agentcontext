import { groupLimits, memberKey, validGroupMembership, type AuditEvent, type ConnectorAccessMode, type EligibleMember, type MigrationBlocker,
  type MigrationMapping, type MigrationPlan, type ResourceGroup, type Workspace } from "@agentcontext/domain";
import type { AuthorisationService, AuthorisationWriteProof, Clock, IdGenerator, OrganisationRepository, ResourceGroupRepository } from "@agentcontext/ports";
import type { ResourceGroups } from "./resource-groups";
import type { AuditService } from "./audit";
import { PlatformConflictError, PlatformNotFoundError, type RequestActor } from "./workspaces";

import type { MigrationUndo } from "@agentcontext/ports";

export interface PreparedBindings {
  blockers: MigrationBlocker[]; mappings: MigrationMapping[]; profiles: string[]; sources: string[];
  current(): boolean; activate(register: MigrationUndo): void;
}
export interface MigrationPreparation {
  actor: RequestActor; workspace: Workspace; to: ConnectorAccessMode; choices: EligibleMember[];
  check(action: "connector:update" | "connector:read" | "agent:update" | "agent:read" | "knowledge:update" | "knowledge:read", type: "agent" | "connector" | "knowledge-source", id: string): Promise<boolean>;
  current(): boolean;
}
interface Dependencies {
  iam: AuthorisationService; organisations: OrganisationRepository; groups: ResourceGroups; records: ResourceGroupRepository; clock: Clock; ids: IdGenerator; audit: AuditService;
  generation: number; current(proof: AuthorisationWriteProof): boolean; generationCurrent(): boolean;
  prepare(input: MigrationPreparation): Promise<PreparedBindings>;
  jobs(ws: string, principal: string): { busy: boolean; needsPause: boolean; restricted: boolean; paused: boolean; stamp: string };
  commit(w: Workspace, event: AuditEvent, groups: ResourceGroup[], current: () => boolean, activate: (register: MigrationUndo) => void): Promise<boolean>;
  record(event: AuditEvent, current: () => boolean): Promise<boolean>;
}
type Attempt = { plan: MigrationPlan; owner: string; org: string; sessionId: string; workspace: Workspace; prepared: PreparedBindings;
  groups: ResourceGroup[]; current(): boolean };
const stale = () => new PlatformConflictError("Migration review changed. Assess again.");
export class ConnectorMigrations {
  private readonly attempts = new Map<string, Attempt>();
  constructor(private readonly d: Dependencies) {}
  async assess(actor: RequestActor, ws: string, input: Pick<MigrationPlan,"generation" | "to" | "groupAction">, sessionId: string, session: () => boolean) {
    const { d } = this;
    const ctx = await d.groups.inventory(actor, ws, session);
    const workspace = ctx.workspace;
    if (workspace.connectorAccessMode === input.to || !ctx.canManage || input.generation !== d.generation) throw stale();
    const proof = await d.iam.requireForWrite({ ...actor, workspaceId: ws, action: "workspace:update" });
    const org = await d.organisations.findById(actor.organisationId);
    if (!org) throw stale();
    const proofs = [proof];
    const check: MigrationPreparation["check"] = async (action, type, id) => {
      const p = await d.iam.evaluateWithValidity({ ...actor, workspaceId: ws, action, resource: { workspaceId: ws, type, id } });
      if (p.decision.allowed) proofs.push(p);
      return p.decision.allowed;
    };
    const current = () => ctx.current() && proofs.every(p => d.current(p));
    const jobs = d.jobs(ws,actor.principalId);
    const blockers = new Set<MigrationBlocker>();
    if (input.to === "independent" && !org.connectorPolicy.allowIndependentConnectors) blockers.add("ORGANISATION_POLICY");
    if (jobs.busy) blockers.add("ACTIVE_WORK");
    if (jobs.needsPause) blockers.add("PAUSE_JOBS");
    if (jobs.restricted) blockers.add("MANAGEMENT_AUTHORITY");
    const empty: PreparedBindings = { mappings: [], blockers: [], profiles: [], sources: [], current: () => true, activate: () => {} };
    let prepared = empty;
    // Sharing or retiring managed resources requires an independent organisation management decision.
    if (ctx.choices.length) {
      const admin = await d.iam.evaluateWithValidity({ ...actor, action: "organisation:connector:manage" });
      if (!admin.decision.allowed) blockers.add("MANAGEMENT_AUTHORITY"); else proofs.push(admin);
    }
    if (!blockers.size) prepared = await d.prepare({ workspace, to: input.to, actor, choices: ctx.choices, current, check });
    for (const b of prepared.blockers) blockers.add(b);
    if (Math.max(prepared.mappings.length, prepared.profiles.length, prepared.sources.length) > groupLimits.mappings) blockers.add("SCOPE_LIMIT");
    const now = d.clock.now().getTime();
    const plan: MigrationPlan = { id: d.ids.next("migration-g" + d.generation), workspaceId: ws, generation: d.generation, from: workspace.connectorAccessMode, to: input.to,
      status: blockers.size ? "blocked" : "ready", blockers: [...blockers], mappings: blockers.size ? [] : prepared.mappings,
      profiles: blockers.size ? [] : prepared.profiles, sources: blockers.size ? [] : prepared.sources,
      groups: [], revision: 1, expiresAt: now + 600000, auditId: null, groupAction: input.groupAction, pausedJobs: jobs.paused };
    const replacements = new Map(plan.mappings.map(m => [memberKey(m.source), m.destination]));
    const groups = d.records.list(ws).flatMap(g => {
      if (g.status !== "active") return [];
      if (!validGroupMembership(g.members)) throw stale();
      const targets = g.members.flatMap(m => replacements.get(memberKey(m)) ?? []);
      if (!targets.length) return [];
      const transformed = g.members.flatMap(m => {
        const target = replacements.get(memberKey(m));
        if (!target || input.groupAction === "retain") return [m];
        return input.groupAction === "map" ? [target] : [];
      });
      // Map iteration keeps the first position of each exact destination, including retained references.
      const members = [...new Map(transformed.map(m => [memberKey(m), m])).values()];
      if (!validGroupMembership(members)) throw stale();
      const mappedKeys = new Set(targets.map(memberKey));
      plan.groups.push({ id: g.id, name: g.name, eligibleMembers: targets.length, mergedMembers: transformed.length - members.length,
        mappedDestinations: input.groupAction === "map" ? members.filter(m => mappedKeys.has(memberKey(m))) : [] });
      if (input.groupAction === "retain") return [];
      return [{ ...g, revision: g.revision + 1, updatedAt: new Date(now).toISOString(), members }];
    });
    const reviewCurrent = () => current() && prepared.current() && d.jobs(ws,actor.principalId).stamp === jobs.stamp && d.clock.now().getTime() < plan.expiresAt;
    if (!current()) throw stale();
    for (const [id, a] of this.attempts) if (now >= a.plan.expiresAt + (a.plan.status === "completed" ? 86400000 : 0)) this.attempts.delete(id);
    if (this.attempts.size >= groupLimits.plans) throw new PlatformConflictError("Migration review limit reached");
    const event = d.audit.createEvent({ ...actor, actorId: actor.principalId, workspaceId: ws, resourceId: ws, resourceType: "workspace",
      action: "connector-migration:assess", outcome: blockers.size ? "denied" : "success",
      metadata: { correlationId: plan.id, previousConnectorAccessMode: plan.from, connectorAccessMode: plan.to, connectorAccessRevision: plan.revision,
        ...(plan.blockers[0] && { reasonCode: plan.blockers[0] }) } });
    if (!await d.record(event, () => {
      if (!current() || !reviewCurrent() || this.attempts.size >= groupLimits.plans) return false;
      this.attempts.set(plan.id, { plan, workspace, prepared, groups, owner: actor.principalId, org: actor.organisationId, sessionId, current: reviewCurrent });
      return true;
    })) throw stale();
    return this.inspect(actor, ws, plan.id, sessionId, session);
  }
  private async access(actor: RequestActor, ws: string, id: string, sessionId: string, session: () => boolean) {
    const a = this.attempts.get(id);
    if (!a || (a.plan.status === "completed" && this.d.clock.now().getTime() >= a.plan.expiresAt + 86400000) || a.owner !== actor.principalId || a.org !== actor.organisationId || a.sessionId !== sessionId || a.workspace.id !== ws)
      throw new PlatformNotFoundError("Migration unavailable");
    const proofs = await Promise.all([this.d.iam.requireForWrite({ ...actor, workspaceId: ws, action: "workspace:update" }),
      this.d.iam.requireForWrite({ ...actor, workspaceId: ws, action: "connector:update" })]);
    const current = () => session() && this.d.generationCurrent() && proofs.every(p => this.d.current(p));
    if (!current()) throw stale();
    return { a, current };
  }
  async inspect(actor: RequestActor, ws: string, id: string, sessionId: string, session: () => boolean) {
    const { a, current } = await this.access(actor, ws, id, sessionId, session);
    const review = a.plan.status === "ready" && a.current();
    const data = structuredClone(a.plan);
    if (!review) {
      data.mappings = []; data.profiles = []; data.sources = []; data.groups = [];
      if (data.status === "ready") { data.status = "blocked"; data.blockers = ["STALE_REVIEW"]; }
    }
    return { data, current: () => current() && a.plan.revision === data.revision && (!review || a.current()) };
  }
  async decide(actor: RequestActor, ws: string, id: string, input: { generation: number; expectedRevision: number; decision: "confirm" | "cancel" },
    sessionId: string, session: () => boolean) {
    const { a, current } = await this.access(actor, ws, id, sessionId, session);
    const cancel = input.decision === "cancel";
    const valid = () => current() && input.generation === a.plan.generation && a.plan.revision === input.expectedRevision &&
      (a.plan.status === "ready" || (cancel && a.plan.status === "blocked")) && (cancel || a.current());
    if (!valid()) {
      if (!cancel && a.plan.status === "ready" && input.expectedRevision === a.plan.revision && input.generation === a.plan.generation && current()) {
        const rejected = this.d.audit.createEvent({ ...actor, actorId: actor.principalId, workspaceId: ws, resourceId: ws, resourceType: "workspace",
          action: "connector-migration:reject", outcome: "failure", metadata: { correlationId: id, reasonCode: "STALE_REVIEW",
            previousConnectorAccessMode: a.plan.from, connectorAccessMode: a.plan.to, connectorAccessRevision: a.plan.revision } });
        await this.d.record(rejected, () => {
          if (!current() || a.plan.status !== "ready" || a.current()) return false;
          a.plan = { ...a.plan, status: "blocked", blockers: ["STALE_REVIEW"], revision: a.plan.revision + 1, auditId: rejected.id };
          return true;
        });
      }
      throw stale();
    }
    const event = this.d.audit.createEvent({ ...actor, actorId: actor.principalId, workspaceId: ws, resourceId: ws, resourceType: "workspace",
      action: cancel ? "connector-migration:cancel" : "connector-migration:commit", outcome: "success", metadata: { correlationId: id,
        previousConnectorAccessMode: a.plan.from, connectorAccessMode: a.plan.to, connectorAccessRevision: a.plan.revision + 1 } });
    const finish = () => { a.plan = { ...a.plan, revision: a.plan.revision + 1, status: cancel ? "cancelled" : "completed", auditId: event.id }; };
    const ok = cancel ? await this.d.record(event, () => { if (!valid()) return false; finish(); return true; }) :
      await this.d.commit({ ...a.workspace, connectorAccessMode: a.plan.to, updatedAt: event.timestamp }, event, a.groups, valid, register => {
        a.prepared.activate(register);
        const previous = a.plan;
        register(() => { a.plan = previous; });
        finish();
      });
    if (!ok) throw stale();
    return this.inspect(actor, ws, id, sessionId, session);
  }
}
