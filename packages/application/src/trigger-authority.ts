import { lambdaScoutGraph, lambdaScoutProfile, lambdaScoutTool, validLambdaMonitoring, sameConnectorTarget, triggerLimits, type TriggerConsent, type TriggerInput, type TriggerVersion } from "@agentcontext/domain";
import type { AgentReader, AuthorisationService, AuthorisationWriteProof, Clock, ManagementRepository, MembershipRepository, ToolPolicyAuthority } from "@agentcontext/ports";
import { InvalidCompositionError, type CompositionValidator } from "./agent-composition";
import type { ConnectorGovernance } from "./connector-governance";
import { withSkillReadProof } from "./execution-skill-access";
import { PlatformNotFoundError, type RequestActor } from "./workspaces";

export const triggerUnavailable = () => new PlatformNotFoundError("Trigger authority unavailable");
interface Dependencies {
  agents: AgentReader;
  iam: AuthorisationService;
  current(proof: AuthorisationWriteProof, at: number): boolean;
  repo: ManagementRepository;
  validator: CompositionValidator;
  governance: ConnectorGovernance;
  policies: ToolPolicyAuthority;
  memberships: MembershipRepository;
  clock: Clock;
  generation: number;
  generationCurrent(): boolean;
}
export class TriggerAuthority {
  constructor(private readonly d: Dependencies) {}
  async access(actor: RequestActor, workspaceId: string, profileId?: string) {
    const resource = profileId ? { type: "agent" as const, id: profileId, workspaceId } : undefined;
    const actions = profileId ? ["agent:read", "agent:execute"] as const : ["workspace:read"] as const;
    const proofs = await Promise.all(actions.map(action =>
      this.d.iam.evaluateWithValidity({ ...actor, workspaceId, action, ...(resource && { resource }) })));
    return () => this.d.generationCurrent() && proofs.every(p => p.decision.allowed && this.d.current(p, this.d.clock.now().getTime()));
  }

  async interactionAccess(actor: RequestActor, ws: string, profileId: string) {
    const access = await this.access(actor, ws, profileId);
    if (!access()) throw triggerUnavailable();
    const revision = this.d.repo.profileRevision?.(profileId);
    const profile = await this.d.repo.findProfile(ws, profileId);
    const version = profile?.currentVersionId && await this.d.repo.findProfileVersion(profileId, profile.currentVersionId);
    const archetype = version && await this.d.repo.findArchetype(version.archetype);
    if (profile?.status !== "active" || !archetype || archetype.graph.id !== "graph-investigator" || archetype.graph.version !== 2) throw triggerUnavailable();
    return () => access() && revision === this.d.repo.profileRevision?.(profileId);
  }

  async prepare(actor: RequestActor, ws: string, input: TriggerInput, version: number, requireCurrentProfile = false) {
    const access = await this.access(actor, ws, input.agentProfileId);
    if (!access()) throw triggerUnavailable();
    const profileRevision = this.d.repo.profileRevision?.(input.agentProfileId);
    if (requireCurrentProfile &&
        (await this.d.repo.findProfile(ws, input.agentProfileId))?.currentVersionId !== input.agentProfileVersionId) throw triggerUnavailable();
    const selection = this.d.repo.selection(input.agentProfileId, actor.principalId);
    const snapshot = await this.d.validator.pin(input.agentProfileId, ws, actor, input.agentProfileVersionId, selection.skill ?? undefined).catch(error => {
      if (error instanceof InvalidCompositionError) throw triggerUnavailable();
      throw error;
    });
    const scout = snapshot.graph.id === lambdaScoutGraph.id && snapshot.graph.version === lambdaScoutGraph.version &&
      snapshot.archetype.id === "scout" && snapshot.agentProfileId === lambdaScoutProfile &&
      snapshot.tools.length === 1 && snapshot.tools[0]?.tool.id === lambdaScoutTool.id && snapshot.tools[0].tool.version === lambdaScoutTool.version;
    const supported = scout ? !!input.monitoring && !input.investigation && validLambdaMonitoring(input.monitoring) && input.schedule.kind !== "webhook" :
      snapshot.graph.id === "graph-investigator" && snapshot.graph.version === 2 && !!input.investigation && !input.monitoring;
    if (!supported || selection.revision !== input.selectionRevision ||
        snapshot.connectorBindings.length !== 1 || !input.consentIds.length) throw triggerUnavailable();
    const membership = await this.d.memberships.findByWorkspaceAndUser(ws, actor.principalId);
    if (membership?.status !== "active") throw triggerUnavailable();
    const binding = snapshot.connectorBindings[0]!;
    const ctx = await this.d.governance.prepare(actor, ws, binding.connectorId);
    if (!ctx || ctx.credential.provider !== "aws") throw triggerUnavailable();
    const grants = input.consentIds.map(id => ctx.grants.find(g => g.id === id && g.principalId === actor.principalId));
    const bindings: TriggerConsent[] = [];
    for (const g of grants) {
      if (!g || g.authorisation.kind !== "background-consent" || !g.target.region ||
          !binding.resourceIds.includes(g.target.providerResourceId) || !binding.regions?.includes(g.target.region) ||
          !binding.requiredCapabilities.includes(g.target.capability) || bindings.some(b => sameConnectorTarget(b, g.target))) throw triggerUnavailable();
      bindings.push({ ...g.target, consentId: g.id, connectorId: g.connectorId, credentialVersion: g.credentialVersion, delegationId: g.authorisation.delegationId });
    }
    // A v1 selection covers one resource. All tools receive the same consent-scoped inventory.
    const first = bindings[0]!;
    if (bindings.some(b => b.providerResourceId !== first.providerResourceId || b.region !== first.region) ||
        !binding.requiredCapabilities.every(cap => bindings.some(b => b.capability === cap))) throw triggerUnavailable();
    const checks = await Promise.all(bindings.map(b => this.d.governance.background(actor, ws, b.connectorId,
      { ...input, ...b }, b, access)));
    const skillProof = await withSkillReadProof(await this.d.iam.requireForWrite({ ...actor, workspaceId: ws, action: "agent:execute",
      resource: { type: "agent", workspaceId: ws, id: input.agentProfileId } }), this.d.iam, this.d.repo, actor, ws, snapshot.skills);
    const toolChecks = await Promise.all(snapshot.tools.map(async t => {
      const def = await this.d.repo.findTool(t.tool);
      if (!def || def.status !== "active" || def.sideEffect !== "read-only" || def.capabilities.includes("external-write")) throw triggerUnavailable();
      // The Lambda graph can declare its optional published search. Background tools are AWS reads only.
      if (!t.connectorId) {
        if (def.id === "search-published" && def.version === 2) return () => true;
        throw triggerUnavailable();
      }
      if (t.connectorId !== binding.connectorId || def.connectorRequirement?.providerId !== "aws") throw triggerUnavailable();
      const proofs = await Promise.all((["tool:execute", "tool:read"] as const).map(action => this.d.iam.evaluateWithValidity({
        ...actor, workspaceId: ws, action, resource: { type: "tool", workspaceId: ws, id: def.id } })));
      const policies = def.connectorRequirement.capabilities.map(capability => this.d.policies.prepare({
        organisationId: actor.organisationId, principalId: actor.principalId, workspaceId: ws, role: membership.role,
        agentProfileId: input.agentProfileId, profileVersionId: input.agentProfileVersionId, graph: snapshot.graph,
        generation: this.d.generation, executionId: "trigger-admission", invocationId: "trigger-admission", attemptId: null,
        argumentHash: "", tool: t.tool, connectorId: binding.connectorId, capability, resource: { id: first.providerResourceId, region: first.region! }
      }));
      return (at: number) => proofs.every(p => p.decision.allowed && this.d.current(p, at)) && policies.every(policy => policy(at).effect === "allow");
    }));
    const current = () => {
      const at = this.d.clock.now().getTime();
      return (!requireCurrentProfile || profileRevision === this.d.repo.profileRevision?.(input.agentProfileId)) &&
        this.d.current(skillProof, at) && checks.every(check => check()) && toolChecks.every(check => check(at)) &&
        snapshot.skills.every(s => this.d.repo.skillAvailable?.(s) !== false);
    };
    if (!current()) throw triggerUnavailable();
    return { version: { version, input: structuredClone(input), bindings, composition: snapshot } satisfies TriggerVersion,
      privateSkill: selection.skill, current };
  }

  async options(actor: RequestActor, ws: string, tasksOnly = false) {
    const access = await this.access(actor, ws);
    if (!access()) throw triggerUnavailable();
    const choices = [];
    const guards = [access];
    for (const agent of await this.d.agents.listByWorkspace(ws)) {
      if (tasksOnly && agent.archetype !== "investigator") continue;
      const profile = await this.d.repo.findProfile(ws, agent.id);
      if (!profile?.currentVersionId || profile.status !== "active") continue;
      const v = await this.d.repo.findProfileVersion(agent.id, profile.currentVersionId);
      if (!v || v.connectorBindings.length !== 1) continue;
      const binding = v.connectorBindings[0]!;
      const ctx = await this.d.governance.prepare(actor, ws, binding.connectorId);
      if (!ctx) continue;
      const selectionRevision = this.d.repo.selection(agent.id, actor.principalId).revision;
      const candidates = ctx.grants.filter(g => g.authorisation.kind === "background-consent" &&
        g.principalId === actor.principalId && g.authorisation.agentProfileVersionId === v.id &&
        g.authorisation.selectionRevision === selectionRevision && g.revokedAt === null && g.expiresAt > this.d.clock.now().getTime());
      const eligible: typeof candidates = [];
      for (const g of candidates) {
        const guard = await this.d.governance.background(actor, ws, binding.connectorId, { agentProfileId: agent.id,
          agentProfileVersionId: v.id, selectionRevision, credentialVersion: g.credentialVersion, consentId: g.id }, g.target, access);
        if (guard()) eligible.push(g);
      }
      for (const resource of binding.resourceIds) {
        for (const region of binding.regions ?? []) {
          const rows = binding.requiredCapabilities.map(cap => eligible.find(g => g.target.providerResourceId === resource &&
            g.target.region === region && g.target.capability === cap));
          if (!rows.length || rows.some(g => !g)) continue;
          const choice = { agentProfileId: agent.id, agentProfileVersionId: v.id, selectionRevision, consentIds: rows.map(g => g!.id) };
          try {
            const pin = await this.prepare(actor, ws, { ...choice, ...(agent.id === lambdaScoutProfile ?
              { monitoring: { signal: "Errors" as const, lookbackMinutes: 15, periodSeconds: 60 as const }, schedule: { kind: "interval" as const, minutes: 15 as const } } :
              { investigation: { question: "Inspect configuration" }, schedule: { kind: "webhook" as const } }) }, 1, tasksOnly);
            choices.push({ ...choice, resource, name: agent.name, region, connectorId: binding.connectorId });
            guards.push(pin.current);
          } catch { continue; }
          if (!tasksOnly || choices.length >= triggerLimits.definitions) break;
        }
        if (choices.length >= triggerLimits.definitions) break;
      }
      if (choices.length >= triggerLimits.definitions) break;
    }
    return { data: choices, current: () => guards.every(check => check()) };
  }
}
