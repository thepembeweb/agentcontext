import { expect, vi } from "vitest";
import { createDemoRuntime, VirtualClock } from "@agentcontext/demo-runtime";
import { awsAccessProfile, type TemplateRegistry, type TriggerSchedule } from "@agentcontext/domain";
import { SyntheticLambdaData } from "@agentcontext/adapters-mock/execution";
import { setFixtureMode, investigator, owner, workspace } from "./graph-test-fixture";
import { simulatedGraphHandler } from "./simulated-graph";

export const current = () => true;
export async function triggerPlatform(templates?: TemplateRegistry, scenario: "lambda-investigation" | "connector-outage" = "lambda-investigation") {
  const clock = new VirtualClock(new Date(Date.UTC(2026, 0, 1)));
  const hasher = { hash: async (s: string) => s, verify: async (s: string, h: string) => s === h };
  const provider = new SyntheticLambdaData();
  const barrier = vi.fn(async (_stage: string) => {});
  const configuration = vi.spyOn(provider, "configuration");
  const runtime = await createDemoRuntime({ clock, hasher, ...(templates && { templates }), syntheticLambdaData: provider, tokens: { ...hasher, issue: async () => { throw new Error("Unused"); } },
    executionHandlerFactory: (catalog, tools, approvals) => simulatedGraphHandler(clock, catalog, tools, undefined, approvals, barrier) });
  await runtime.load(scenario);
  return { runtime, clock, provider, barrier, configuration };
}
export async function setupTrigger(schedule: TriggerSchedule = { kind: "interval", minutes: 15 }, personal = false,
  question = "What is the configuration of checkout?", existing?: Awaited<ReturnType<typeof triggerPlatform>>) {
  const f = await setupTriggerAuthority(schedule, personal, question, existing);
  const { s, principal, input } = f;
  const created = (await s.triggers.create(principal, workspace, input, current)).data;
  const history = async () => (await s.triggers.history(principal, workspace, created.id, current)).data;
  return { ...f, created, history };
}

export async function setupTriggerAuthority(schedule: TriggerSchedule = { kind: "interval", minutes: 15 }, personal = false,
  question = "What is the configuration of checkout?", existing?: Awaited<ReturnType<typeof triggerPlatform>>, automatic = false) {
  const platform = existing ?? await triggerPlatform();
  const { runtime, clock, provider, barrier, configuration } = platform;
  const s = runtime.state;
  const time = s.clock.now().getTime();
  if (!automatic) await s.stopWorker(); // Most fixtures drive the same queue and native worker explicitly.
  const issuer = personal ? owner : { ...owner, principalId: "user-olivia" };
  const principal = personal ? { ...owner, principalId: "user-alex" } : owner;
  await s.workspaces.addMember(owner, workspace, "olivia@example.test", "editor");
  const profile = (await s.compositionRepository.findProfile(workspace, investigator))!;
  let v = (await s.compositionRepository.findProfileVersion(investigator, profile.currentVersionId!))!;
  if (personal) {
    await setFixtureMode(s,"independent");
    const local = await s.awsConnectors.create(owner, workspace, { name: "Synthetic personal checkout", accountId: "000000000000",
      partition: "aws", authentication: "temporary-session", enabledRegions: ["eu-west-1"], accessProfile: awsAccessProfile });
    await s.awsConnectors.operate(owner, workspace, local.id, { operation: "verify", expectedRevision: local.accessRevision });
    const previous = v;
    v = { ...v, version: v.version + 1, id: investigator + "-personal", tools: v.tools.map(b => b.connectorId ? { ...b, connectorId: local.id } : b),
      connectorBindings: v.connectorBindings.map(b => ({ ...b, connectorId: local.id, mode: "independent", regions: ["eu-west-1"],
        resourceIds: b.resourceIds.filter(id => id.endsWith(":checkout")) })) };
    expect(await s.compositionRepository.appendVersion(v, previous.id)).toBe("updated");
  }
  const connectorId = v.connectorBindings[0]!.connectorId;
  let { data: access } = await s.connectorGovernance.inspect(issuer, workspace, connectorId, current);
  for (const target of access.targets.filter(t => t.providerResourceId.endsWith(":checkout"))) {
    let delegationId: string | null = null;
    const expiresAt = time + (personal ? 3_000_000 : 86_400_000);
    if (personal) {
      access = (await s.connectorGovernance.create(issuer, workspace, connectorId, { expectedRevision: access.revision, principalId: principal.principalId,
        authorisation: { kind: "delegation", purposes: ["background"] }, target, expiresAt }, current)).data;
      delegationId = access.grants.at(-1)!.id;
    }
    access = (await s.connectorGovernance.create(issuer, workspace, connectorId, { expectedRevision: access.revision, principalId: principal.principalId,
      authorisation: { kind: "background-consent", agentProfileId: investigator, agentProfileVersionId: v.id, selectionRevision: 0, delegationId },
      target, expiresAt }, current)).data;
  }
  const input = { agentProfileId: investigator, agentProfileVersionId: v.id, selectionRevision: 0,
    consentIds: access.grants.filter(g => g.authorisation.kind === "background-consent").map(g => g.id), investigation: { question }, schedule };
  const enqueue = vi.spyOn(s.executionQueue, "enqueue");
  const rows = () => s.executionRepository.listByWorkspace(workspace);
  const revoke = () => s.connectorGovernance.revoke(issuer, workspace, connectorId, access.grants[0]!.id, access.revision, current);
  return { platform, runtime, s, provider, barrier, input, enqueue, rows, revoke, configuration, issuer, principal, connectorId, access, v, advance: (ms: number) => clock.advance(ms) };
}
