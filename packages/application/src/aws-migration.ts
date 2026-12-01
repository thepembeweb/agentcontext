import { awsRoleArn, awsScopeIncluded, awsVisibleResources, permitsCredential, type AgentProfile, type AgentProfileVersion,
  type AwsConfiguration, type AwsResourceScope, type MigrationMapping, type OrganisationConnectorPolicy } from "@agentcontext/domain";
import type { MigrationUndo, Clock, IdGenerator, CompositionConnectorDirectory, AwsConnectorRepository } from "@agentcontext/ports";
import { InvalidCompositionError, type CompositionValidator } from "./agent-composition";
import { PlatformNotFoundError } from "./workspaces";
import type { MigrationPreparation, PreparedBindings } from "./connector-migrations";

export async function prepareAwsMigration(input: MigrationPreparation, d: { repository: AwsConnectorRepository; clock: Clock; ids: IdGenerator;
  policy: OrganisationConnectorPolicy; validator: CompositionValidator; profiles: { profile: AgentProfile; version: AgentProfileVersion }[];
  otherMembers: boolean; profileCurrent(): boolean; hasConsents(id: string): boolean; profileAuthority(id: string): Promise<(() => boolean) | null>;
  verify(r: AwsConfiguration): Promise<{ reason: string; inventory: AwsConfiguration["inventory"]; probes: AwsConfiguration["probes"] }>;
  activate(records: AwsConfiguration[], versions: AgentProfileVersion[], register: MigrationUndo): void }) {
  const { workspace: w, to, actor } = input;
  const now = d.clock.now().toISOString(), stamp = d.repository.revision();
  const all = d.repository.list(w.organisationId);
  const touched = all.filter(r => r.ownership.type === "workspace" ? r.ownership.workspaceId === w.id && r.status !== "disabled" :
    r.shares.some(s => s.workspaceId === w.id && s.status === "active"));
  const writes: AwsConfiguration[] = [], versions: AgentProfileVersion[] = [], mappings: MigrationMapping[] = [];
  const destinations = new Map<string, AwsConfiguration>();
  const guards: (() => boolean)[] = [];
  const result: PreparedBindings = { blockers: [], mappings, sources: [], profiles: [], current: () => d.profileCurrent() &&
    stamp === d.repository.revision() && guards.every(check => check()), activate: register => d.activate(writes, versions, register) };
  const independent = to === "independent";
  for (const old of touched) {
    if (!independent && old.authentication === "temporary-session" && d.otherMembers) { result.blockers.push("PERSONAL_SCOPE"); break; }
    const eligible = input.choices.filter(r => r.member.connectorId === old.id);
    if (!eligible.length || !await input.check("connector:update","connector",old.id) ||
        (old.authentication === "temporary-session" && old.createdBy !== actor.principalId)) {
      result.blockers.push("MANAGEMENT_AUTHORITY"); break;
    }
    if (!permitsCredential(d.policy,"aws",independent ? "workspace-role" : "managed-role",independent)) { result.blockers.push("ORGANISATION_POLICY"); break; }
    const scope = awsVisibleResources(old,w.id);
    if (!scope.length || scope.some(r => !eligible.some(e => e.member.providerResourceId === r.providerResourceId && e.member.region === r.region &&
      r.capabilities.every(c => e.capabilities.includes(c))))) { result.blockers.push("UNMAPPED_BINDING"); break; }
    let target: AwsConfiguration;
    if (independent) {
      const id = d.ids.next("aws");
      target = { ...old, id, name: old.name, authentication: "workspace-role", ownership: { type: "workspace", organisationId: w.organisationId, workspaceId: w.id },
        enabledRegions: [...new Set(scope.map(r => r.region))], externalId: null, expectedRoleArn: awsRoleArn(old.accountId,id), stackName: null,
        templateVersion: null, stackRegion: null, status: "pending_setup", lastVerifiedAt: null, verificationReason: null, createdAt: now, updatedAt: now,
        createdBy: actor.principalId, configurationRevision: 1, accessRevision: 1, inventory: [], probes: [], shares: [], sessionExpiresAt: null };
      const verified = await d.verify(target);
      if (verified.reason !== "VERIFIED" || scope.some(r => !awsScopeIncluded(r,verified.inventory))) { result.blockers.push("DESTINATION_UNAVAILABLE"); break; }
      target = { ...target, status: "connected", verificationReason: "VERIFIED", lastVerifiedAt: now, probes: verified.probes,
        inventory: scope.map(r => ({ ...verified.inventory.find(v => v.providerResourceId === r.providerResourceId && v.region === r.region)!, capabilities: r.capabilities })) };
      writes.push({ ...old, updatedAt: now, accessRevision: old.accessRevision + 1, shares: old.shares.map(s =>
        s.workspaceId === w.id && s.status === "active" ? { ...s, status: "revoked", revision: s.revision + 1, updatedAt: now } : s) });
    } else {
      const managed = all.find(r => r.ownership.type === "organisation" && r.status === "connected" && r.accountId === old.accountId && r.accessProfile === old.accessProfile);
      if (!managed || writes.some(r => r.id === managed.id) || scope.some(r => !awsScopeIncluded(r,managed.inventory)) ||
        d.hasConsents(managed.id) || !await input.check("connector:read","connector",managed.id)) { result.blockers.push("DESTINATION_UNAVAILABLE"); break; }
      const previous = managed.shares.find(s => s.workspaceId === w.id);
      const share = { id: previous?.id ?? d.ids.next("aws-share"), workspaceId: w.id, connectorId: managed.id, organisationId: w.organisationId,
        grantedBy: actor.principalId, status: "active" as const, revision: (previous?.revision ?? 0) + 1, resources: scope,
        createdAt: previous?.createdAt ?? now, updatedAt: now };
      target = { ...managed, accessRevision: managed.accessRevision + 1, updatedAt: now, shares: [...managed.shares.filter(s => s.workspaceId !== w.id), share] };
      writes.push({ ...old, status: "disabled", accessRevision: old.accessRevision + 1, updatedAt: now });
    }
    writes.push(target); destinations.set(old.id,target);
    for (const row of eligible) mappings.push({ source: row.member, destination: { ...row.member, connectorId: target.id }, capabilities: row.capabilities });
  }
  const resources = (r: AwsConfiguration | undefined) => r ? awsVisibleResources(r,w.id).map((s: AwsResourceScope) =>
    ({ connectorId: r.id, providerResourceId: s.providerResourceId, capabilities: s.capabilities, regions: [s.region] })) : [];
  const byId = (id: string) => [...destinations.values()].find(r => r.id === id);
  const directory: CompositionConnectorDirectory = {
    findConnector: async (ws,id) => { const r = byId(id); return ws === w.id && r ? { id, status: "active", provider: "aws", ownership: r.ownership } : null; },
    listConnectorResources: async id => resources(byId(id)), listSharedResources: async (ws,id) => ws === w.id ? resources(byId(id)) : [] };
  for (const { profile, version } of d.profiles) {
    if (result.blockers.length) break;
    if (!await input.check("agent:read","agent",profile.id) || !await input.check("agent:update","agent",profile.id)) { result.blockers.push("MANAGEMENT_AUTHORITY"); break; }
    const guard = await d.profileAuthority(profile.id).catch((error: unknown) => {
      if (error instanceof PlatformNotFoundError) return null;
      throw error;
    });
    if (!guard) { result.blockers.push("MANAGEMENT_AUTHORITY"); break; }
    guards.push(guard);
    if (version.connectorBindings.some(b => !destinations.has(b.connectorId))) { result.blockers.push("UNMAPPED_BINDING"); break; }
    const { id: _id, version: ordinal, createdAt: _time, createdBy: _user, agentProfileId, sourceTemplate, ...base } = version;
    const composition = { ...base, tools: base.tools.map(t => t.connectorId ? { ...t, connectorId: destinations.get(t.connectorId)!.id } : t),
      connectorBindings: base.connectorBindings.map(b => ({ ...b, mode: to, connectorId: destinations.get(b.connectorId)!.id })) };
    const validated = await d.validator.validateMigration(composition,{ ...w, connectorAccessMode: to },directory,actor).catch((error: unknown) => {
      if (error instanceof InvalidCompositionError) return null;
      throw error;
    });
    if (!validated) { result.blockers.push("UNMAPPED_BINDING"); break; }
    versions.push({ ...validated, sourceTemplate, agentProfileId, id: d.ids.next("profile-version"), version: ordinal + 1, createdAt: now, createdBy: actor.principalId });
    result.profiles.push(profile.name);
  }
  return result;
}
