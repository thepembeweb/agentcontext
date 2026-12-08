import { expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { apiContract, type DemoScenarioId, QaActiveFixtureStatus, QaProfileId } from "@agentcontext/contracts";
import { BrowserDemoTokenProvider, createDemoRuntime, demoTransportContext, demoOrganisation, demoOrganisationId, demoPassword, qaOwner, qaProfile,
  VirtualClock, type QaProfileId as Profile, type QaRuntimeMode } from "@agentcontext/demo-runtime";
import { discloseResponse, executeOperation } from "@agentcontext/transport";
import type { DurableIdentityRepository, DurableIdentityState } from "@agentcontext/ports";
import { simulatedGraphHandler } from "./simulated-graph";
import { validateQaFixtures } from "./qa-validation";

const platform = "workspace-platform";
const repositoryWorkspace = "workspace-qa-repository";
const lambda = "agent-lambda-investigator";
const allowed = () => true;
const actor = (name: string) => ({ principalId: "user-" + name, organisationId: demoOrganisationId, requestId: "qa-runtime-test" });
const clock = () => new VirtualClock(new Date("2026-01-15T12:00:00.000Z"));
const hasher = { hash: async (input: string) => "fixture-" + input, verify: async (input: string, hash: string) => hash === "fixture-" + input };
function runtime(profileId: Profile | undefined, mode: QaRuntimeMode, identities?: DurableIdentityRepository) {
  return createDemoRuntime({
    ...(profileId && { qaProfileId: profileId }), clock: clock(), hasher, tokens: new BrowserDemoTokenProvider(),
    ...(identities && { identities }),
    ...(mode === "simulated" && { executionHandlerFactory: (catalog, tools, approvals, elapsed, consume, scheduler) =>
      simulatedGraphHandler(elapsed, catalog, tools, scheduler, approvals, undefined, consume) })
  });
}

it("validates the accepted QA catalogue, canonical scenarios and preparation prerequisites", async () => {
  expect(await validateQaFixtures(fileURLToPath(new URL("../../../", import.meta.url)))).toMatchObject({
    personas: 14, workspaces: 10, scenarios: 16, tests: 49, journeys: 29
  });
});

it.each(QaProfileId.options.flatMap(profile => qaProfile(profile).modes.map(mode => ({ profile, mode }))))(
  "prepares $profile in $mode without external fetch", async ({ profile, mode }) => {
    const request = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("QA must not dispatch network requests"));
    let active: Awaited<ReturnType<typeof runtime>> | undefined;
    try {
      active = await runtime(profile, mode);
      const state = active.state;
      const status = QaActiveFixtureStatus.parse(active.inspect().qa);
      const configuration = qaProfile(profile);
      expect(status.scenarioId).toBe(configuration.baseScenarioId);
      const nativeOnly = mode === "mock" && configuration.preparation.includes("repository-investigator");
      expect(status.preparation.version).toBe(1);
      expect(new Set(status.preparation.applied)).toEqual(
        new Set(configuration.preparation.filter(step => !nativeOnly || step !== "repository-investigator")));
      expect(status.preparation.skipped).toEqual(nativeOnly ?
        [{ preparationId: "repository-investigator", reason: "unsupported-runtime" }] : []);
      const owner = await state.authentication.login("qa-owner@example.test", demoPassword, "owner", "login");
      expect(owner.user).toMatchObject({ id: status.defaultOwnerId, organisationRole: "organisation-owner" });
      expect((await state.identity.workspaces.listByOrganisation(demoOrganisationId)).length).toBe(qaProfile(profile).workspaces.length);
      if (profile === "full" || profile === "knowledge") {
        expect((await state.publication.list(actor("maya"), "workspace-checkout")).some(review => review.status === "awaiting-review")).toBe(true);
        expect(await state.evaluation.listDatasets(actor("maya"), "workspace-checkout"))
          .toEqual([expect.objectContaining({ name: "Checkout order processing" })]);
      }
      if (profile === "full" || profile === "github") {
        const setups = await state.githubManagement(actor("olivia"), "fixture").list({});
        expect(setups.setups[0]).toMatchObject({ progress: "activated", shares: [
          { workspaceId: platform, repositoryIds: [60], usable: true },
          { workspaceId: "workspace-engineering", repositoryIds: [61], usable: true }
        ] });
        expect(await state.sources.listSources(actor("maya"), "workspace-engineering"))
          .toEqual(expect.arrayContaining([expect.objectContaining({ name: "QA Managed Runbooks README" })]));
      }
      if (profile === "aws") {
        const inventory = await state.awsConnectors.discover(actor("priya"), repositoryWorkspace);
        expect(inventory.some(connector => connector.mode === "independent" && connector.resources.length > 0)).toBe(true);
        expect(await state.awsConnectors.discover(actor("daniel"), "workspace-cloud")).toEqual([]);
      }
      if (profile === "tasks") {
        expect((await state.tasks.list(actor("daniel"), platform, allowed)).data).toMatchObject([
          { status: "draft", nextRunAt: null, version: { configuration: { notificationPolicy: { kind: "first_match" } } } }
        ]);
        expect(state.executionQueue.pendingCount()).toBe(0);
      }
      if (profile === "failures") expect(active.inspect().activeFaults).toEqual([{ id: "indexing-failure", remaining: 1 }]);
      expect(request).not.toHaveBeenCalled();
    } finally { await active?.state.stopWorker(); request.mockRestore(); }
  }
);

it("keeps organisation, membership, exact grants and account lifecycle checks authoritative", async () => {
  const active = await runtime("security", "simulated");
  const state = active.state;
  const proof = (name: string, action: "agent:read" | "agent:update" | "agent:execute", id = lambda) =>
    state.authorisation.require({ ...actor(name), workspaceId: platform, action, resource: { id, type: "agent", workspaceId: platform } });
  const login = (name: string) => state.authentication.login(name + "@example.test", demoPassword, name, "qa-test");
  try {
    await expect(state.workspaces.listMembers(actor("daniel"), platform)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ user: expect.objectContaining({ id: "user-thomas" }) })
    ]));
    await expect(proof("olivia", "agent:read")).rejects.toThrow();
    await expect(proof("alex", "agent:update")).resolves.toBeDefined();
    await expect(proof("jordan", "agent:update")).rejects.toThrow();
    await expect(proof("thomas", "agent:read")).rejects.toThrow();
    await expect(proof("thomas", "agent:update", "agent-checkout-knowledge")).resolves.toBeDefined();
    await expect(proof("james", "agent:execute", "agent-checkout-knowledge")).rejects.toThrow();
    await expect(login("james")).resolves.toMatchObject({ user: { id: "user-james" } });
    const run = await state.executionService.create(actor("james"), platform, { agentProfileId: lambda });
    expect(run.status).toBe("queued");
    await state.executionWorker.processNext();
    expect(await state.executionRepository.findById(run.id)).toMatchObject({ status: "succeeded" });
    await expect(login("emma")).resolves.toMatchObject({ user: { id: "user-emma" } });
    await expect(proof("emma", "agent:read")).rejects.toThrow();
    await expect(login("temporary")).resolves.toMatchObject({ user: { mustChangePassword: true } });
    await expect(proof("temporary", "agent:read")).rejects.toThrow();
    await expect(login("suspended")).rejects.toThrow();
  } finally { await state.stopWorker(); }
});

it("scopes the Independent GitHub credential to Priya's workspace", async () => {
  const active = await runtime("github", "simulated");
  const state = active.state;
  try {
    const personal = state.githubManagement(actor("priya"), "fixture");
    const [setup] = (await personal.list({ workspaceId: repositoryWorkspace })).setups;
    expect(setup).toMatchObject({ selected: [60], credentialStatus: "active" });
    await expect(personal.inspect({ workspaceId: "workspace-checkout" }, setup!.id)).rejects.toThrow();
    await expect(state.githubManagement(actor("daniel"), "fixture").inspect({ workspaceId: repositoryWorkspace }, setup!.id)).rejects.toThrow();
  } finally { await state.stopWorker(); }
});

it("uses Sarah's real Jira review authority and preserves Maya's accepted reviewer alias", async () => {
  const active = await runtime("approvals", "simulated");
  const state = active.state;
  try {
    const run = await state.executionService.create(actor("daniel"), platform, { agentProfileId: "agent-checkout-follow-up",
      idempotencyKey: "qa-sarah-jira", jiraTask: { question: "Create a follow-up task for the checkout investigation." } });
    await state.executionWorker.processNext();
    const [row] = (await state.approvals.list(actor("sarah"), platform, allowed)).data;
    expect(row?.status).toBe("pending");
    expect((await state.approvals.detail(actor("maya"), platform, row!.id, allowed)).data.relationship).toBe("eligible-reviewer");
    await expect(state.approvals.resolve(actor("sarah"), "workspace-cloud", row!.id,
      { expectedRevision: row!.revision, decision: "approved", reason: "outside-purpose" }, allowed)).rejects.toThrow();
    await expect(state.approvals.resolve(actor("jordan"), platform, row!.id,
      { expectedRevision: row!.revision, decision: "approved", reason: "reviewed" }, allowed)).rejects.toThrow();
    await state.approvals.resolve(actor("sarah"), platform, row!.id,
      { expectedRevision: row!.revision, decision: "denied", reason: "insufficient-evidence" }, allowed);
    await state.executionWorker.processNext();
    expect((await state.approvals.detail(actor("sarah"), platform, row!.id, allowed)).data.status).toBe("denied");
    expect(await state.executionRepository.findById(run.id)).not.toMatchObject({ status: "succeeded" });
  } finally { await state.stopWorker(); }
});

it("preserves a valid generation after failed replacement, then fences its session on reset", async () => {
  let snapshot: DurableIdentityState = { organisation: demoOrganisation, accounts: [{
    user: qaOwner,
    credential: { userId: "user-olivia", passwordHash: await hasher.hash(demoPassword),
      passwordChangedAt: clock().now().toISOString(), credentialVersion: 1 }
  }], ownershipAudit: [] };
  const store = { load: vi.fn(async () => structuredClone(snapshot)), save: async (state: DurableIdentityState) => { snapshot = state; } };
  const active = await runtime("minimal", "mock", store);
  try {
    const previous = active.state;
    const owner = await previous.authentication.login("qa-owner@example.test", demoPassword, "restart", "login");
    const session = await previous.authentication.observationSession(owner.token);
    store.load.mockResolvedValueOnce(snapshot).mockRejectedValueOnce(new Error("candidate failed"));
    await expect(active.reset()).rejects.toThrow("candidate failed");
    expect(active.state).toBe(previous);
    expect(session.current()).toBe(true);
    await active.reset();
    expect(active.state.simulationGeneration).toBe(previous.simulationGeneration + 1);
    expect(session.current()).toBe(false);
    await expect(active.state.authentication.login("qa-owner@example.test", demoPassword, "restart", "login"))
      .resolves.toMatchObject({ user: { id: "user-olivia" } });
  } finally { await active.state.stopWorker(); }
});

it("rebuilds one task draft or Scout schedule per generation without creating startup runs", async () => {
  const active = await runtime("tasks", "simulated");
  try {
    for (const scenario of ["lambda-task-conversation", "scout-anomaly"] as const) {
      await active.load(scenario);
      const before = active.state.triggerRepository.all();
      expect(before).toHaveLength(1);
      const { generation, status, nextDue } = before[0]!;
      await active.reset();
      expect(active.state.triggerRepository.all()).toMatchObject([{ generation: generation + 1, status, nextDue }]);
      expect(active.state.executionQueue.pendingCount()).toBe(0);
    }
  } finally { await active.state.stopWorker(); }
});


const transportRequest = {
  params: {}, query: {}, contentType: null, sessionToken: null, csrfToken: null,
  clientKey: "qa-readiness", trustedOrigin: true, body: undefined, requestId: "qa-readiness"
};
type Runtime = Awaited<ReturnType<typeof runtime>>;

async function loadScenario(active: Runtime, id: typeof DemoScenarioId.options[number]) {
  const state = active.state;
  const authenticated = await state.authentication.login(qaOwner.email, demoPassword, "qa-readiness", "login");
  const session = await state.authentication.observationSession(authenticated.token);
  const current = active.inspect();
  await active.manage(actor("olivia"), session.current, { operation: "load", id,
    expectedGeneration: current.generation, expectedRevision: current.revision });
  expect(session.current()).toBe(false);
}

async function getReadiness(active: Runtime) {
  const authenticated = await active.state.authentication.login(qaOwner.email, demoPassword, "qa-readiness", "login");
  const deps = demoTransportContext(active);
  const reply = await executeOperation("listDemoScenarios", { ...transportRequest, sessionToken: authenticated.token }, deps);
  expect(reply.status).toBe(200);
  return apiContract.listDemoScenarios.responses[200].parse(reply.body).data;
}

it.each([["simulated", "jira-follow-up"], ["mock", "explicit-resource-denial"]] as const)(
  "publishes the full receipt and replaces it with the actual generation in %s", async (mode, alternate) => {
    const active = await runtime("full", mode);
    const managed = () => active.state.githubManagement(actor("olivia"), "fixture").list({});
    const personal = () => active.state.githubManagement(actor("priya"), "fixture").list({ workspaceId: repositoryWorkspace });
    const selected = () => active.state.sources.listGitHubRepositories(actor("daniel"), platform);
    const datasets = () => active.state.evaluation.listDatasets(actor("maya"), "workspace-checkout");
    const pending = async () => (await active.state.publication.list(actor("maya"), "workspace-checkout"))
      .filter(review => review.status === "awaiting-review");
    try {
      const base = await getReadiness(active);
      const expected = qaProfile("full").preparation.filter(id => mode === "simulated" || id !== "repository-investigator");
      expect(base).toMatchObject({ current: "knowledge-assistant", generation: 1, qa: {
        profileId: "full", mode, scenarioId: "knowledge-assistant", defaultOwnerId: qaOwner.id
      } });
      expect(new Set(base.qa?.preparation.applied)).toEqual(new Set(expected));
      expect(await managed()).toMatchObject({ setups: [{ progress: "activated", shares: [
        { workspaceId: platform, repositoryIds: [60], usable: true },
        { workspaceId: "workspace-engineering", repositoryIds: [61], usable: true }
      ] }] });
      expect(await personal()).toMatchObject({ setups: [{ progress: "activated", selected: [60] }] });
      expect((await selected()).map(connector => connector.resources.map(resource => resource.providerResourceId))).toEqual([["60"]]);
      expect(await datasets()).toHaveLength(1);
      expect(await pending()).toHaveLength(1);
      const profiles = await active.state.agents.listByWorkspace(platform);
      expect(profiles.filter(agent => agent.name === "QA Repository Investigator")).toHaveLength(mode === "simulated" ? 1 : 0);

      await loadScenario(active, alternate);
      const replaced = await getReadiness(active);
      expect(replaced).toMatchObject({ current: alternate, generation: 2, qa: { profileId: "full", scenarioId: alternate,
        preparation: { applied: [], skipped: qaProfile("full").preparation.map(preparationId => ({ preparationId, reason: "alternate-scenario" })) }
      } });
      expect((await managed()).setups).toEqual([]);
      expect((await personal()).setups).toEqual([]);
      expect(await datasets()).toEqual([]);
      expect(await pending()).toEqual([]);
      if (mode === "simulated") {
        expect(active.state.jira?.connector().connector.status).toBe("active");
        for (const reviewer of ["user-maya", "user-sarah"]) {
          await expect(active.state.identity.memberships.findByWorkspaceAndUser(platform, reviewer)).resolves.toMatchObject({ role: "owner" });
        }
        await expect(active.state.identity.memberships.findByWorkspaceAndUser(platform, "user-daniel")).resolves.toMatchObject({ role: "owner" });
      }

      await loadScenario(active, "knowledge-assistant");
      const restored = await getReadiness(active);
      expect(restored.generation).toBe(3);
      expect(restored.qa).toEqual(base.qa);
      expect((await managed()).setups).toHaveLength(1);
      expect((await personal()).setups).toHaveLength(1);
      expect((await selected()).map(connector => connector.resources.map(resource => resource.providerResourceId))).toEqual([["60"]]);
      expect(await datasets()).toHaveLength(1);
      expect(await pending()).toHaveLength(1);

      await loadScenario(active, "new-organisation");
      expect(await getReadiness(active)).toMatchObject({ current: "new-organisation", generation: 4, qa: {
        preparation: { applied: [], skipped: qaProfile("full").preparation.map(preparationId => ({ preparationId, reason: "empty-scenario" })) }
      } });
    } finally { await active.state.stopWorker(); }
  }
);

it.each(["mock", "simulated"] as const)("serves only safe generation context to signed-in QA members in %s", async mode => {
  const ordinary = await runtime(undefined, mode);
  const active = await runtime("full", mode);
  const invoke = (target: Runtime, operation: "getQaFixtureContext" | "listDemoScenarios" | "health", sessionToken: string | null = null) =>
    executeOperation(operation, { ...transportRequest, sessionToken }, demoTransportContext(target));
  try {
    expect((await invoke(ordinary, "getQaFixtureContext")).status).toBe(404);
    expect((await invoke(ordinary, "health")).body).not.toHaveProperty("qa");
    expect((await invoke(active, "getQaFixtureContext")).status).toBe(401);
    expect((await invoke(active, "health")).body).toMatchObject({ qa: { fixtureVersion: 1, profileId: "full", generation: 1 } });
    const emma = await active.state.authentication.login("emma@example.test", demoPassword, "qa-context", "login");
    expect((await invoke(active, "listDemoScenarios", emma.token)).status).toBe(403);
    await active.state.users.update(actor("olivia"), "user-emma", { displayName: "Changed account label" });
    expect((await active.state.authentication.authenticate(emma.token)).displayName).toBe("Changed account label");
    const result = await invoke(active, "getQaFixtureContext", emma.token);
    expect(result.status).toBe(200);
    const { data } = apiContract.getQaFixtureContext.responses[200].parse(result.body);
    expect(data).toMatchObject({ actorId: "user-emma", revision: active.inspect().revision });
    expect(data).not.toHaveProperty("activity");
    expect(data).not.toHaveProperty("activeFaults");
    expect(data.personas).toHaveLength(14);
    expect(data.personas.find(row => row.userId === "user-emma")).toMatchObject({ displayName: "Emma", memberships: [] });
    expect(data.personas.find(row => row.userId === "user-olivia")?.email).toBe("qa-owner@example.test");
    expect(data.preparation).toEqual(active.inspect().qa?.preparation);
    expect(JSON.stringify(result.body)).not.toMatch(/passwordHash|csrfToken|initializationId|sessionToken|accessToken|Synthetic-demo-password/u);
    for (const persona of data.personas) {
      expect(Object.keys(persona).sort()).toEqual([
        "accountState", "aliases", "displayName", "email", "id", "memberships", "organisationRole", "purpose", "switchEligibility", "userId"
      ]);
    }

    await loadScenario(active, "new-organisation");
    expect((await invoke(active, "getQaFixtureContext", emma.token)).status).toBe(401);
    expect((await invoke(active, "health")).body).toMatchObject({ qa: { generation: 2 } });
    const owner = await active.state.authentication.login(qaOwner.email, demoPassword, "qa-context", "login");
    const blank = apiContract.getQaFixtureContext.responses[200].parse((await invoke(active, "getQaFixtureContext", owner.token)).body).data;
    expect(blank.generation).toBe(2);
    expect(blank.personas.map(row => row.userId)).toEqual([qaOwner.id]);
    expect(blank.preparation.skipped.map(step => step.reason)).toEqual(Array.from({ length: 5 }, () => "empty-scenario"));
  } finally {
    await Promise.all([active.state.stopWorker(), ordinary.state.stopWorker()]);
  }
});

it.each(["mock", "simulated"] as const)("denies prepared fixture context after generation replacement before disclosure in %s", async mode => {
  const active = await runtime("full", mode);
  try {
    const owner = await active.state.authentication.login(qaOwner.email, demoPassword, "qa-context", "login");
    const prepared = await executeOperation("getQaFixtureContext", {
      ...transportRequest, sessionToken: owner.token
    }, demoTransportContext(active));
    expect(prepared.status).toBe(200);
    const { data } = apiContract.getQaFixtureContext.responses[200].parse(prepared.body);
    expect(data.generation).toBe(active.inspect().generation);

    await loadScenario(active, "new-organisation");
    expect(active.inspect().generation).toBe(data.generation + 1);
    // The HTTP and MSW adapters call this again immediately before sending the response.
    expect(discloseResponse(prepared, transportRequest.requestId)).toEqual({
      status: 401, body: { code: "UNAUTHORIZED", message: "Invalid credentials or session", requestId: transportRequest.requestId }
    });
  } finally { await active.state.stopWorker(); }
});

it("records the canonical retrieval dataset when the alternate scenario itself prepares it", async () => {
  const active = await runtime("full", "mock");
  try {
    await loadScenario(active, "retrieval-regression");
    const status = (await getReadiness(active)).qa?.preparation;
    expect(status?.applied).toEqual(["retrieval-dataset"]);
    expect(status?.skipped).toHaveLength(4);
    expect(status?.skipped.map(step => step.preparationId)).not.toContain("retrieval-dataset");
    expect(await active.state.evaluation.listDatasets(actor("maya"), "workspace-checkout")).toHaveLength(1);
  } finally { await active.state.stopWorker(); }
});

it("retains the active receipt when a replacement fails during connector preparation", async () => {
  const active = await runtime("full", "simulated");
  try {
    const original = active.state;
    const before = await getReadiness(active);
    expect(before.qa?.preparation.applied).toContain("independent-github");
    await original.governance.updateConnectorPolicy(actor("olivia"), {
      expectedAllowIndependentConnectors: true, allowIndependentConnectors: false
    });
    await expect(active.reset()).rejects.toThrow();
    expect(active.state).toBe(original);
    expect(await getReadiness(active)).toMatchObject({ generation: before.generation, qa: before.qa });
    expect((await original.githubManagement(actor("olivia"), "fixture").list({})).setups).toHaveLength(1);
  } finally { await active.state.stopWorker(); }
});

it("keeps preparation history distinct from connector withdrawal and effective membership", async () => {
  const active = await runtime("full", "simulated");
  try {
    const state = active.state;
    const before = await getReadiness(active);
    const managed = state.githubManagement(actor("olivia"), "fixture");
    const [setup] = (await managed.list({})).setups;
    const share = setup?.shares.find(item => item.workspaceId === platform);
    if (!setup || !share) throw new Error("Missing prepared Managed share");
    await managed.operate({}, setup.id, { operation: "restrict", workspaceId: platform,
      expectedRevision: share.revision, repositoryIds: [] });
    expect(await state.sources.listGitHubRepositories(actor("daniel"), platform)).toEqual([]);

    const permission = { ...actor("alex"), workspaceId: platform, action: "agent:update" as const,
      resource: { id: lambda, workspaceId: platform, type: "agent" as const } };
    await expect(state.authorisation.require(permission)).resolves.toBeDefined();
    const membership = await state.identity.memberships.findByWorkspaceAndUser(platform, "user-alex");
    if (!membership) throw new Error("Missing prepared editor");
    await state.workspaces.changeMemberRole(actor("daniel"), platform, membership.id, "viewer");
    await expect(state.authorisation.require(permission)).rejects.toThrow();
    const current = await getReadiness(active);
    expect(current.qa).toEqual(before.qa);
    expect(current.qa?.personas.find(persona => persona.userId === "user-alex")?.memberships)
      .toContainEqual({ workspaceId: platform, role: "editor" });
  } finally { await active.state.stopWorker(); }
});

it.each(["mock", "simulated"] as const)("keeps the ordinary %s health and Lab responses free of QA metadata", async mode => {
  const active = await runtime(undefined, mode);
  try {
    const deps = demoTransportContext(active);
    const health = await executeOperation("health", transportRequest, deps);
    expect(apiContract.health.responses[200].parse(health.body)).toEqual({
      status: "ok", mode, timestamp: active.state.clock.now().toISOString()
    });
    const owner = await active.state.authentication.login("olivia@example.test", demoPassword, "qa-readiness", "login");
    const reply = await executeOperation("listDemoScenarios", { ...transportRequest, sessionToken: owner.token }, deps);
    expect(reply.status).toBe(200);
    expect(apiContract.listDemoScenarios.responses[200].parse(reply.body).data).not.toHaveProperty("qa");
  } finally { await active.state.stopWorker(); }
});

it.each(["mock", "simulated"] as const)("denies every Scenario Lab write to actual non-owners in %s", async mode => {
  const active = await runtime("full", mode);
  const deps = demoTransportContext(active);
  const json = { ...transportRequest, contentType: "application/json" };
  const before = active.inspect();
  const pin = { expectedGeneration: before.generation, expectedRevision: before.revision };
  const changes = [
    { operation: "advance", milliseconds: 1 },
    { operation: "advance-next", workspaceId: platform, triggerId: "trigger-unavailable", expectedTriggerRevision: 1 },
    { operation: "activate", rule: { id: "model-refusal", remaining: 1 } },
    { operation: "clear", id: "model-refusal" },
    { operation: "clear-all" },
    { operation: "defaults" }
  ];
  try {
    const login = (name: string) => active.state.authentication.login(name + "@example.test", demoPassword, name, "qa-lab");
    for (const name of ["daniel", "alex", "taylor", "james", "emma"]) {
      const { token, csrfToken } = await login(name);
      const auth = { ...json, sessionToken: token, csrfToken };
      expect((await executeOperation("listDemoScenarios", auth, deps)).status).toBe(403);
      expect((await executeOperation("loadDemoScenario", {
        ...auth, params: { id: "healthy" }, body: JSON.stringify(pin)
      }, deps)).status).toBe(403);
      expect((await executeOperation("resetDemo", { ...auth, body: JSON.stringify(pin) }, deps)).status).toBe(403);
      for (const change of changes) {
        expect((await executeOperation("changeScenarioLab", {
          ...auth, body: JSON.stringify({ ...pin, ...change })
        }, deps)).status).toBe(403);
      }
    }
    const ownerSession = await login("qa-owner");
    await active.state.users.update(actor("olivia"), "user-daniel", { organisationRole: "organisation-owner" });
    await active.state.users.update(actor("daniel"), "user-olivia", { organisationRole: "organisation-member" });
    expect((await executeOperation("listDemoScenarios", { ...json, sessionToken: ownerSession.token }, deps)).status).toBe(401);
    const qa = await login("qa-owner");
    expect(qa.user.organisationRole).toBe("organisation-member");
    const auth = { ...json, sessionToken: qa.token, csrfToken: qa.csrfToken };
    expect((await executeOperation("resetDemo", { ...auth, body: JSON.stringify(pin) }, deps)).status).toBe(403);
    expect((await executeOperation("changeScenarioLab", { ...auth, body: JSON.stringify({
      ...pin, operation: "advance", milliseconds: 1
    }) }, deps)).status).toBe(403);

    const replacementOwner = await login("daniel");
    for (const change of [{ operation: "advance", milliseconds: 86400001 },
      { operation: "activate", rule: { id: "model-refusal", remaining: 33 } }]) {
      expect((await executeOperation("changeScenarioLab", {
        ...json, sessionToken: replacementOwner.token, csrfToken: replacementOwner.csrfToken,
        body: JSON.stringify({ ...pin, ...change })
      }, deps)).status).toBe(400);
    }
    expect(active.inspect()).toEqual(before);
  } finally { await active.state.stopWorker(); }
});
