import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { applyMigrations, migrationStatus, verifyIndexes } from "@agentcontext/adapters-mongodb";
import { atlassianReservation, MongoAtlassianGrantRegistry, MongoAtlassianSetup } from "@agentcontext/adapters-mongodb/atlassian-onboarding";
import type { AtlassianOAuthProfile, AtlassianSetupStatus } from "@agentcontext/contracts/atlassian-onboarding";
import { credentialBinding, reference, versionReference } from "@agentcontext/credential-management";
import { composeAtlassianOnboarding } from "../src/atlassian/onboarding";
import type { AtlassianOnboardingConfiguration } from "../src/atlassian/onboarding";
import type { AtlassianSender } from "../src/atlassian/transport";
import * as provider from "../src/provider";
import { clock, fixturePorts, openChild, openFixture, testProvider } from "./fixture";
import { testDatabase } from "../../../packages/adapters-mongodb/test/database";
import { deferred } from "./deferred";

const application = {
  id: "agentcontext-3lo", applicationId: "offline-app", clientId: "offline-client", revision: 1,
  redirectUri: "https://agentcontext.example.test/oauth/callback", clientSecretReference: "operator-owned",
  profiles: ["jira", "confluence-spaces", "confluence-pages"]
};
const secret = "synthetic-central-client-secret", access = "synthetic-access-token", refresh = "synthetic-rotating-refresh";
const code = "synthetic-provider-code";
const cloudId = "cloud-one", secondCloud = "cloud-two", accountId = "atlassian-consenting-user";
const jira = ["read:jira-user", "read:jira-work"];
const confluence = ["read:confluence-user", "read:space:confluence", "read:page:confluence"];
const site = (id: string, scopes: string[]) => ({ id, name: "Same display name", url: "https://test.atlassian.net", scopes });
const token = () => Response.json({ access_token: access, token_type: "Bearer", refresh_token: refresh, expires_in: 3600 });
const project = { id: "12345678901234567890", key: "RENAMED", name: "Fixture project" };
const space = { id: "space-7", key: "RENAMED", name: "Fixture space", status: "current" };
const page = { id: "page-9", spaceId: space.id, parentId: null, version: { number: 4 }, status: "current" };
const command = ({ id, setupRevision, accessRevision }: AtlassianSetupStatus, operationId: string) =>
  ({ id, setupRevision, accessRevision, operationId });
const version = ({ id, setupRevision, accessRevision }: AtlassianSetupStatus) => ({ id, setupRevision, accessRevision });

function response(url: URL, request: RequestInit) {
  if (url.href === "https://auth.atlassian.com/oauth/token") {
    expect(request.method).toBe("POST");
    expect(JSON.parse(String(request.body))).toMatchObject({ code, client_secret: secret });
    return token();
  }
  expect(url.origin).toBe("https://api.atlassian.com");
  expect(request.method).toBe("GET");
  expect(new Headers(request.headers).get("authorization")).toBe("Bearer " + access);
  if (url.pathname === "/oauth/token/accessible-resources") return Response.json([
    site(cloudId, jira), site(cloudId, confluence), site(secondCloud, jira), site(secondCloud, confluence)
  ]);
  if (url.pathname.endsWith("/myself")) return Response.json({ accountId, active: true });
  if (url.pathname.endsWith("/user/current")) return Response.json({ accountId, type: "known" });
  if (url.pathname.endsWith("/project/search")) return Response.json({ startAt: 0, maxResults: 50, isLast: true, values: [project] });
  if (url.pathname.endsWith("/mypermissions")) return Response.json({
    permissions: { BROWSE_PROJECTS: { key: "BROWSE_PROJECTS", havePermission: true } }
  });
  if (url.pathname.endsWith("/api/v2/spaces")) return Response.json({ results: [space] });
  if (url.pathname.endsWith("/api/v2/spaces/" + space.id)) return Response.json(space);
  if (url.pathname.endsWith("/api/v2/pages/" + page.id)) return Response.json(page);
  throw new Error("Unexpected provider path");
}

async function fixture() {
  let time = clock.now().getTime();
  const testClock = { now: () => new Date(time) }, f = await openFixture(testClock);
  const independent = () => f.db.collection("workspace_modes").updateOne(
    { organisationId: f.actor.organisationId }, { $set: { mode: "independent" } });
  const env = { ...process.env, SECRET_MANAGEMENT_PROVIDER: testProvider, CREDENTIAL_PROVIDER_MODE: "local-test",
    CREDENTIAL_REGION: "us-east-1", CREDENTIAL_AWS_ACCOUNT: "123456789012", CREDENTIAL_NAMESPACE: "test" };
  let sequence = 0;
  const ids = { next: (prefix: string) => prefix + "-" + ++sequence };
  const hash = (value: string) => createHash("sha256").update(value);
  const proof = { sessionToken: f.sessionToken, csrfToken: f.csrfToken };
  const send = vi.fn<AtlassianSender>(async (url, init) => response(url, init));
  const attach = async (runtime = f.runtime, registry = f.runtime, overrides: Partial<AtlassianOnboardingConfiguration> = {}) => {
    const service = await composeAtlassianOnboarding(runtime, registry, testClock, ids, {
      currentApplication: () => ({ ...application, grantRegistryDatabase: registry.db.databaseName }), receiptKey: hash("synthetic-receipt:" + f.database).digest(), env, send,
      entropy: () => hash("deterministic-entropy:" + ++sequence).digest(),
      readClientSecret: async key => { expect(key).toBe(application.clientSecretReference); return secret; }, ...overrides
    });
    const api = await service.authenticate(f.actor.organisationId, f.actor.workspaceId, proof);
    return { service, api };
  };
  const callback = (url: string | null) => {
    expect(url).not.toBeNull();
    return new URLSearchParams({ state: new URL(url!).searchParams.get("state")!, code }).toString();
  };
  const initialize = async (profile: AtlassianOAuthProfile = "jira") => {
    await independent();
    const { api, service } = await attach();
    const created = await api.create({ operationId: "create", profile });
    const begun = await api.begin(command(created, "consent"));
    return { api, service, created, begun, query: callback(begun.authorizationUrl) };
  };
  return { f, attach, initialize, callback, independent, send, proof, advance: (ms: number) => { time += ms; } };
}


it("extends an accepted 011 registry and preserves its complete migration receipts", async () => {
  const f = await testDatabase();
  try {
    const before = await migrationStatus(f.db);
    const published = before?.applied.slice(0, 11);
    expect(published).toHaveLength(11);
    await f.db.collection<{ _id: string; applied: unknown[] }>("schema_control").updateOne({ _id: "registry" }, {
      $set: { applied: published! }, $inc: { revision: -1 }
    });
    for (const name of ["atlassian_connector_setups", "atlassian_oauth_attempts", "atlassian_setup_operations", "atlassian_grant_reservations"]) {
      await f.db.collection(name).drop();
    }
    await applyMigrations(f.runtime, clock);
    const after = await migrationStatus(f.db);
    expect(after?.applied.slice(0, 11)).toEqual(published);
    expect(after?.applied[11]).toMatchObject({ version: 12, id: "012-atlassian-onboarding" });
    await verifyIndexes(f.db);
  } finally { await f.close(); }
}, 30_000);

it("keeps a lost exchange unknown after restart and fences the old state when reauthorization wins", async () => {
  const t = await fixture();
  const runtime = await openChild(t.f.database);
  try {
    const { api, service, query } = await t.initialize();
    t.send.mockRejectedValueOnce(new Error("synthetic-lost-provider-response"));
    const handle = await service.stageCallback(t.f.actor.organisationId, query);
    const unknown = await api.continueCallback(handle);
    expect(unknown.progress).toBe("exchange_unknown");
    const restarted = await t.attach(runtime);
    expect(await restarted.api.status({ id: unknown.id })).toEqual(unknown);
    await expect(restarted.service.stageCallback(t.f.actor.organisationId, query)).rejects.toMatchObject({ code: "not_found" });
    const result = await Promise.allSettled(["reauthorize-one", "reauthorize-two"].map(operationId =>
      restarted.api.begin(command(unknown, operationId))));
    expect(result.filter(value => value.status === "fulfilled")).toHaveLength(1);
    expect(await t.f.db.collection("connector_credentials").countDocuments()).toBe(0);
    expect(t.send).toHaveBeenCalledTimes(1);
  } finally { await runtime.close(); await t.f.close(); }
}, 30_000);

it("cannot publish a grant if the pending setup is abandoned while exchange transport is in flight", async () => {
  const t = await fixture();
  let complete: (value: Response) => void = () => {};
  let called: () => void = () => {};
  const started = new Promise<void>(resolve => { called = resolve; });
  try {
    const { api, service, query, begun } = await t.initialize();
    const handle = await service.stageCallback(t.f.actor.organisationId, query);
    t.send.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; called(); }));
    const exchanging = api.continueCallback(handle);
    const checked = expect(exchanging).rejects.toMatchObject({ code: "conflict" });
    await started;
    const pending = await api.status({ id: begun.setup.id });
    expect(pending.progress).toBe("exchanging");
    await expect(api.abandon(command(pending, "abandon-in-flight"))).resolves.toMatchObject({ progress: "abandoned" });
    complete(token());
    await checked;
    await service.drain();
    expect(await t.f.db.collection("connector_credentials").countDocuments()).toBe(0);
    expect(await t.f.db.collection("atlassian_oauth_attempts").findOne({})).toMatchObject({ status: "superseded", grant: null });
    expect(t.send).toHaveBeenCalledTimes(1);
  } finally { complete(token()); await t.f.close(); }
}, 30_000);

it("distinguishes a provider denial from an outdated trusted application revision", async () => {
  const t = await fixture();
  try {
    await t.independent();
    let approved = application;
    const { api, service } = await t.attach(t.f.runtime, t.f.runtime, { currentApplication: () => ({ ...approved, grantRegistryDatabase: t.f.database }) });
    const created = await api.create({ operationId: "create", profile: "jira" });
    const begun = await api.begin(command(created, "begin"));
    const state = new URL(begun.authorizationUrl!).searchParams.get("state")!;
    const denial = await service.stageCallback(t.f.actor.organisationId, new URLSearchParams({
      state, error: "access_denied", error_description: "Synthetic provider error"
    }).toString());
    const rejected = await api.continueCallback(denial);
    expect(rejected.progress).toBe("authorization_denied");
    const retry = await api.begin(command(rejected, "retry"));
    const handle = await service.stageCallback(t.f.actor.organisationId, t.callback(retry.authorizationUrl));
    approved = { ...application, revision: 2 };
    await expect(api.continueCallback(handle)).rejects.toMatchObject({ code: "authority-denied" });
    expect(t.send).not.toHaveBeenCalled();
  } finally { await t.f.close(); }
}, 30_000);

it("denies withdrawn Jira Browse Projects and an incomplete resource listing without changing selection", async () => {
  const t = await fixture();
  try {
    const { api, admitted } = await exchangeGrant(t);
    const bound = await selectSite(api, admitted);
    const selection = { product: "jira", projectIds: [project.id] };
    t.send.mockImplementation(async (url, init) => url.pathname.endsWith("/mypermissions") ?
      Response.json({ permissions: { BROWSE_PROJECTS: { key: "BROWSE_PROJECTS", havePermission: false } } }) : response(url, init));
    await expect(api.selectResources({ ...command(bound, "select-without-permission"), selection }))
      .rejects.toMatchObject({ code: "permission-unconfirmed" });
    t.send.mockImplementation(async (url, init) => {
      if (!url.pathname.endsWith("/project/search")) return response(url, init);
      const startAt = Number(url.searchParams.get("startAt"));
      return Response.json({ startAt, maxResults: 50, isLast: false, values: [{ ...project, id: String(900 + startAt) }] });
    });
    await expect(api.discoverResources(version(bound))).resolves.toMatchObject({ complete: false });
    await expect(api.selectResources({ ...command(bound, "incomplete"), selection })).rejects.toMatchObject({ code: "pagination-limit" });
    expect(await api.status({ id: bound.id })).toEqual(bound);
  } finally { await t.f.close(); }
}, 30_000);

it("denies an unavailable Confluence page or a page moved to a different space before verification", async () => {
  const t = await fixture();
  try {
    const { api, admitted } = await exchangeGrant(t, "confluence-pages");
    const bound = await selectSite(api, admitted);
    const selection = { product: "confluence", selection: { kind: "page", spaceId: space.id, pageId: page.id } };
    t.send.mockImplementation(async (url, init) => url.pathname.endsWith("/api/v2/pages/" + page.id) ?
      Response.json({ ...page, spaceId: "other-space" }) : response(url, init));
    await expect(api.selectResources({ ...command(bound, "other-space"), selection })).rejects.toMatchObject({ code: "page-inaccessible" });
    t.send.mockImplementation(async (url, init) => response(url, init));
    const selected = await api.selectResources({ ...command(bound, "exact-page"), selection });
    t.send.mockImplementation(async (url, init) => url.pathname.endsWith("/api/v2/pages/" + page.id) ?
      new Response(null, { status: 404 }) : response(url, init));
    await expect(api.verify(command(selected, "verify-missing-page"))).rejects.toMatchObject({ code: "page-inaccessible" });
    expect(await api.status({ id: bound.id })).toEqual(selected);
  } finally { await t.f.close(); }
}, 30_000);

it("rechecks organisation policy and revoked local authority before dispatch or disclosure", async () => {
  const t = await fixture();
  try {
    const { api, service, query } = await t.initialize();
    const handle = await service.stageCallback(t.f.actor.organisationId, query);
    await t.f.db.collection("iam_organisations").updateOne({ id: t.f.actor.organisationId }, {
      $set: { "connectorPolicy.allowIndependentConnectors": false }, $inc: { revision: 1 }
    });
    await expect(api.continueCallback(handle)).rejects.toMatchObject({ code: "not_found" });
    await t.f.db.collection("iam_organisations").updateOne({ id: t.f.actor.organisationId }, {
      $set: { "connectorPolicy.allowIndependentConnectors": true }, $inc: { revision: 1 }
    });
    await t.f.db.collection("iam_sessions").updateOne({ id: t.f.actor.sessionId }, {
      $set: { revokedAt: clock.now().toISOString() }
    });
    await expect(api.continueCallback(handle)).rejects.toMatchObject({ code: "not_found" });
    expect(t.send).not.toHaveBeenCalled();
  } finally { await t.f.close(); }
}, 30_000);

async function operationalEnrollment(t: TestFixture, profile: AtlassianOAuthProfile = "jira",
  overrides: Partial<AtlassianOnboardingConfiguration> = {}, registry = t.f.runtime) {
  await t.independent();
  const { api, service } = await t.attach(t.f.runtime, registry, { operationalFixtures: true, ...overrides });
  const created = await api.create({ operationId: "create", profile });
  const started = await api.begin(command(created, "consent"));
  const callback = await service.stageCallback(t.f.actor.organisationId, t.callback(started.authorizationUrl));
  const admitted = await api.continueCallback(callback);
  const bound = await selectSite(api, admitted);
  const selection = profile === "jira" ? { product: "jira", projectIds: [project.id] } :
    { product: "confluence", selection: { kind: "page-tree", spaceId: space.id, pageId: page.id } };
  const selected = await api.selectResources({ ...command(bound, "select"), selection });
  const verified = await api.verify(command(selected, "verify"));
  if (!api.operational) throw new Error("Expected deterministic operational composition");
  return { api, service, verified, operations: api.operational };
}

const verifyTarget = { kind: "jira-project", projectId: project.id } as const;
const action = (pin: Awaited<ReturnType<NonNullable<Api["operational"]>["binding"]>>,
  target: unknown = verifyTarget, clockOffset = 90_000) => ({
  ...pin, operation: "verify-resource", deadline: clock.now().getTime() + clockOffset, requestBudget: 16, target
});
const rotated = "synthetic-successor-refresh";
const rotatedAccess = "synthetic-successor-access";
const refreshResponse = (replacement = rotated) => Response.json({
  access_token: rotatedAccess, refresh_token: replacement, token_type: "Bearer", expires_in: 30
});
function setRefresh(t: TestFixture, exchange: () => Response | Promise<Response> = () => refreshResponse()) {
  const observed = vi.fn(exchange);
  t.send.mockImplementation(async (url, init) => {
    if (url.origin === "https://auth.atlassian.com") {
      expect(url.href).toBe("https://auth.atlassian.com/oauth/token");
      expect(init.method).toBe("POST");
      expect(init.redirect).toBe("error");
      expect(JSON.parse(String(init.body))).toMatchObject({
        grant_type: "refresh_token", client_id: application.clientId, client_secret: secret
      });
      return observed();
    }
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + rotatedAccess);
    return response(url, { ...init, headers: { authorization: "Bearer " + access } });
  });
  return observed;
}

it("preserves the complete migration 012 registry while adding operational indexes", async () => {
  const f = await testDatabase();
  try {
    const before = await migrationStatus(f.db);
    const published = before?.applied.slice(0, 12);
    expect(published?.at(-1)).toMatchObject({ version: 12, id: "012-atlassian-onboarding" });
    await f.db.collection<{ _id: string }>("schema_control").updateOne({ _id: "registry" }, {
      $set: { applied: published! }, $inc: { revision: -1 }
    });
    for (const name of ["atlassian_refresh_attempts", "atlassian_application_revisions"]) await f.db.collection(name).drop();
    await applyMigrations(f.runtime, clock);
    const after = await migrationStatus(f.db);
    expect(after?.applied.slice(0, 12)).toEqual(published);
    expect(after?.applied.at(-1)).toMatchObject({ version: 13, id: "013-atlassian-operational-authority" });
    await verifyIndexes(f.db);
  } finally { await f.close(); }
}, 30_000);

it("activates explicitly, admits only exact foreground verification and rotates provider-bound material", async () => {
  const t = await fixture(), registry = await testDatabase();
  try {
    const { operations, verified, api, service } = await operationalEnrollment(t, "jira", {}, registry.runtime);
    const old = await stored(t);
    await expect(operations.binding({ id: verified.id })).rejects.toMatchObject({ code: "not_found" });
    const pin = await operations.activate(command(verified, "activate"));
    expect(await operations.activate(command(verified, "activate"))).toEqual(pin);
    const outside = await service.authenticate(t.f.actor.organisationId, "different-workspace", t.proof);
    await expect(outside.operational?.verify(action(pin))).rejects.toBeDefined();
    const invalid = [
      { operation: "jira-issue-write" }, { grantGeneration: "0".repeat(64) },
      { credentialVersion: "0".repeat(64) }, { cloudId: secondCloud }, { product: "confluence" },
      { purpose: "background" }, { store: "other-provider" }, { target: { ...verifyTarget, projectId: "another-project" } }
    ];
    t.send.mockClear();
    for (const changed of invalid) await expect(operations.verify({ ...action(pin), ...changed })).rejects.toBeDefined();
    expect(t.send).not.toHaveBeenCalled();
    const exchanges = setRefresh(t);
    const result = await operations.verify(action(pin));
    expect(result).toMatchObject({ binding: { ...pin, credentialVersion: expect.not.stringMatching("^" + pin.credentialVersion + "$") },
      target: verifyTarget });
    expect(exchanges).toHaveBeenCalledTimes(1);
    await expect(operations.verify(action(pin))).rejects.toMatchObject({ code: "authority-denied" });
    await expect(operations.verify(action(result.binding))).resolves.toMatchObject({ target: verifyTarget });
    expect(exchanges).toHaveBeenCalledTimes(1);
    const exact = await t.f.db.collection("connector_credential_versions").findOne({ "ref.versionId": result.binding.credentialVersion });
    expect(exact?.ref).toMatchObject({ store: old.store, credentialId: old.credentialId });
    const history = await registry.db.collection("atlassian_refresh_attempts").findOne({});
    expect(history).toMatchObject({ previous: old, outcome: { phase: "committed", intent: { ref: exact?.ref } } });
    noDisclosure([result, exact, history]);
    expect(JSON.stringify([result, exact, history])).not.toContain(rotated);
    const status = await api.status({ id: pin.id });
    const retired = await api.retire(command(status, "retire-operational"));
    expect(retired.progress).toBe("reauthorization_required");
    const atRevocation = t.send.mock.calls.length;
    await expect(operations.verify(action(result.binding))).rejects.toBeDefined();
    expect(t.send).toHaveBeenCalledTimes(atRevocation);
    let current = retired;
    for (let index = 0; index < 4 && current.retirement !== "scheduled"; index++) {
      current = await api.recoverRetirement(command(current, "clean-exact-" + index));
    }
    expect(current.retirement).toBe("scheduled");
    expect(await registry.db.collection("atlassian_grant_reservations").findOne({ id: pin.grantGeneration }))
      .toMatchObject({ kind: "closed" });
  } finally { await registry.close(); await t.f.close(); }
}, 30_000);

it("fences a second worker and leaves a cancelled dispatched rotation unknown across restart", async () => {
  const t = await fixture(), child = await openChild(t.f.database);
  const held = deferred<Response>(), entered = deferred<void>();
  try {
    const { operations, verified, service } = await operationalEnrollment(t);
    const pin = await operations.activate(command(verified, "activate"));
    const other = (await t.attach(child, child, { operationalFixtures: true })).api.operational!;
    const exchanges = setRefresh(t, () => { entered.resolve(); return held.promise; });
    const control = new AbortController();
    const first = operations.verify(action(pin), control.signal);
    const outcome = first.then(() => null, (error: unknown) => error);
    await Promise.race([entered.promise, outcome.then(error => { throw error ?? new Error("Expected a held refresh"); })]);
    await expect(other.verify(action(pin))).rejects.toMatchObject({ code: "unknown-refresh-exchange" });
    control.abort();
    expect(await outcome).toBeInstanceOf(Error);
    let drained = false;
    const drain = service.drain().then(() => { drained = true; });
    expect(drained).toBe(false);
    t.advance(16_000);
    await expect(other.verify(action(pin))).rejects.toMatchObject({ code: "unknown-refresh-exchange" });
    held.resolve(refreshResponse());
    await drain;
    expect(exchanges).toHaveBeenCalledTimes(1);
    expect(await t.f.db.collection("atlassian_refresh_attempts").findOne({})).toMatchObject({
      outcome: { phase: "blocked", reason: "outcome-unknown" }
    });
    expect(await other.binding({ id: pin.id })).toEqual(pin);
  } finally { held.resolve(refreshResponse()); await child.close(); await t.f.close(); }
}, 30_000);

it("allows takeover only for an expired claim that never dispatched", async () => {
  const t = await fixture(), child = await openChild(t.f.database);
  try {
    const { operations, verified } = await operationalEnrollment(t);
    const pin = await operations.activate(command(verified, "activate"));
    const broken = (await t.attach(child, child, { operationalFixtures: true,
      readClientSecret: async () => { throw new Error("fixture resolver unavailable"); } })).api.operational!;
    const exchanges = setRefresh(t);
    await expect(broken.verify(action(pin))).rejects.toBeDefined();
    expect(exchanges).not.toHaveBeenCalled();
    expect(await t.f.db.collection("atlassian_refresh_attempts").findOne({})).toMatchObject({ outcome: { phase: "claimed" }, fence: 1 });
    t.advance(15_000);
    await expect(operations.verify(action(pin))).resolves.toMatchObject({ target: verifyTarget });
    expect(exchanges).toHaveBeenCalledTimes(1);
    expect(await t.f.db.collection("atlassian_refresh_attempts").findOne({})).toMatchObject({ outcome: { phase: "committed" }, fence: 2 });
  } finally { await child.close(); await t.f.close(); }
}, 30_000);

it.each([
  ["rejected", () => Response.json({ error: "invalid_grant", error_description: secret }, { status: 403 })],
  ["scope-withdrawn", () => Response.json({ error: "invalid_scope" }, { status: 400 })],
  ["outcome-unknown", () => Response.json({ access_token: rotatedAccess, refresh_token: refresh, token_type: "Bearer", expires_in: 30 })],
  ["outcome-unknown", () => Response.json({ error: secret }, { status: 429 })],
  ["outcome-unknown", () => Response.json({ error: secret }, { status: 503 })],
  ["outcome-unknown", () => Response.redirect("https://example.test/oauth/token")],
  ["outcome-unknown", () => new Response("x".repeat(65_537), { headers: { "content-type": "application/json" } })]
] as const)("classifies refresh %s and never replays a consumed or ambiguous token", async (reason, reply) => {
  const t = await fixture();
  try {
    const { operations, verified } = await operationalEnrollment(t);
    const pin = await operations.activate(command(verified, "activate"));
    const exchanges = setRefresh(t, reply);
    const error: unknown = await operations.verify(action(pin)).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    noDisclosure(error);
    const journal = await t.f.db.collection("atlassian_refresh_attempts").findOne({});
    expect(journal).toMatchObject({ outcome: { phase: "blocked", reason } });
    await expect(operations.verify(action(pin))).rejects.toMatchObject({ code: "unknown-refresh-exchange" });
    expect(exchanges).toHaveBeenCalledTimes(1);
  } finally { await t.f.close(); }
}, 30_000);

it("denies an unselected descendant before refresh and denies stale activation evidence", async () => {
  const t = await fixture();
  try {
    const { operations, verified } = await operationalEnrollment(t, "confluence-pages");
    const pin = await operations.activate(command(verified, "activate"));
    t.send.mockClear();
    await expect(operations.verify(action(pin, { kind: "confluence-tree-root", spaceId: space.id, pageId: "descendant" })))
      .rejects.toMatchObject({ code: "authority-denied" });
    expect(t.send).not.toHaveBeenCalled();
    const exchange = setRefresh(t);
    const root = { kind: "confluence-tree-root", spaceId: space.id, pageId: page.id };
    await expect(operations.verify(action(pin, root))).resolves.toMatchObject({ target: root, binding: { product: "confluence" } });
    expect(exchange).toHaveBeenCalledTimes(1);
  } finally { await t.f.close(); }
  const stale = await fixture();
  try {
    const { operations, verified } = await operationalEnrollment(stale);
    stale.advance(3_600_000);
    await expect(operations.activate(command(verified, "activate-expired"))).rejects.toBeDefined();
  } finally { await stale.f.close(); }
}, 30_000);

it("recovers the exact successor after a committed provider write loses its acknowledgement", async () => {
  const t = await fixture(), child = await openChild(t.f.database);
  const storage = provider.composeStorage;
  let interrupted = false;
  try {
    vi.spyOn(provider, "composeStorage").mockImplementation(async (...args) => {
      const ports = await storage(...args);
      return { ...ports, writer: async () => {
        const writer = await ports.writer();
        return { ...writer, async store(ref: Parameters<typeof writer.store>[0], value: Parameters<typeof writer.store>[1],
          initial: boolean, signal?: AbortSignal) {
          await writer.store(ref, value, initial, signal);
          if (!initial && !interrupted) {
            interrupted = true;
            throw new Error("synthetic-lost-write-ack");
          }
        } };
      } };
    });
    const { operations, verified } = await operationalEnrollment(t);
    const binding = await operations.activate(command(verified, "activate"));
    let sequence = 0;
    const exchanges = setRefresh(t, () => refreshResponse(++sequence === 1 ? rotated : rotated + "-again"));
    await expect(operations.verify(action(binding))).rejects.toBeDefined();
    expect(interrupted).toBe(true);
    expect((await operations.binding({ id: binding.id })).credentialVersion).toBe(binding.credentialVersion);
    const uncertain = await t.f.db.collection("atlassian_refresh_attempts").findOne({});
    expect(uncertain?.outcome?.phase).toBe("admitting");
    t.advance(15_000);
    const reopened = (await t.attach(child, child, { operationalFixtures: true })).api.operational!;
    const verifiedAgain = await reopened.verify(action(binding));
    expect(exchanges).toHaveBeenCalledTimes(2);
    const recovered = await t.f.db.collection("atlassian_refresh_attempts").findOne({ id: uncertain?.id });
    expect(recovered).toMatchObject({ fence: 2, outcome: { phase: "committed", intent: uncertain?.outcome?.intent } });
    const postRecovery = await t.f.db.collection("atlassian_refresh_attempts").findOne({
      "previous.versionId": uncertain?.outcome?.intent?.ref?.versionId
    });
    expect(postRecovery).toMatchObject({ outcome: { phase: "committed", intent: { ref: { versionId: verifiedAgain.binding.credentialVersion } } } });
  } finally { vi.restoreAllMocks(); await child.close(); await t.f.close(); }
}, 30_000);

it("reads a committed local rotation after a lost acknowledgement without replaying its old refresh", async () => {
  const t = await fixture(), child = await openChild(t.f.database);
  try {
    const { operations, verified } = await operationalEnrollment(t);
    const pin = await operations.activate(command(verified, "activate"));
    const pending = t.f.runtime.transaction.bind(t.f.runtime);
    vi.spyOn(t.f.runtime, "transaction").mockImplementation(async (name, ...args) => {
      const result = await pending(name, ...args);
      if (name === "atlassian-refresh-publish") throw new Error("synthetic-lost-publication-ack");
      return result;
    });
    const exchanges = setRefresh(t);
    await expect(operations.verify(action(pin))).rejects.toBeDefined();
    const reopened = (await t.attach(child, child, { operationalFixtures: true })).api.operational!;
    const successor = await reopened.binding({ id: pin.id });
    expect(successor.credentialVersion).not.toBe(pin.credentialVersion);
    await expect(reopened.verify(action(pin))).rejects.toMatchObject({ code: "authority-denied" });
    expect(exchanges).toHaveBeenCalledTimes(1);
  } finally { vi.restoreAllMocks(); await child.close(); await t.f.close(); }
}, 30_000);

it.each(["connector", "configuration", "session", "workspace"] as const)(
  "fences refresh publication when %s authority changes during physical dispatch", async withdrawal => {
    const t = await fixture(), child = await openChild(t.f.database);
    const held = deferred<Response>(), entered = deferred<void>();
    try {
      const { operations, api, verified, service } = await operationalEnrollment(t);
      const pin = await operations.activate(command(verified, "activate"));
      const exchanges = setRefresh(t, () => { entered.resolve(); return held.promise; });
      const running = operations.verify(action(pin));
      const outcome = running.then(() => null, (error: unknown) => error);
      await Promise.race([entered.promise, outcome.then(error => { throw error ?? new Error("Expected a held refresh"); })]);
      if (withdrawal === "connector") await api.abandon(command(await api.status({ id: pin.id }), "abandon-during-refresh"));
      if (withdrawal === "configuration") await t.attach(child, child, { operationalFixtures: true,
        currentApplication: () => ({ ...application, revision: 2, grantRegistryDatabase: t.f.database }) });
      if (withdrawal === "session") await t.f.db.collection("iam_sessions").updateOne({ id: t.f.actor.sessionId },
        { $set: { expiresAt: clock.now().toISOString() } });
      if (withdrawal === "workspace") await t.f.db.collection("workspace_modes").updateOne({ workspaceId: t.f.actor.workspaceId },
        { $set: { mode: "managed" }, $inc: { authorityRevision: 1 } });
      held.resolve(refreshResponse());
      expect(await outcome).toBeInstanceOf(Error);
      await service.drain();
      expect(exchanges).toHaveBeenCalledTimes(1);
      expect(await t.f.db.collection("connector_credential_versions").countDocuments()).toBe(1);
      expect(await t.f.db.collection("atlassian_refresh_attempts").findOne({})).toMatchObject({ outcome: { phase: "dispatched" } });
      await expect(operations.verify(action(pin))).rejects.toBeDefined();
      expect(exchanges).toHaveBeenCalledTimes(1);
    } finally { held.resolve(refreshResponse()); await child.close(); await t.f.close(); }
  }, 30_000
);

it("accounts for the refresh budget and exclusive access-token expiry", async () => {
  const t = await fixture();
  try {
    const { operations, verified } = await operationalEnrollment(t);
    const pin = await operations.activate(command(verified, "activate"));
    let sequence = 0;
    const exchanges = setRefresh(t, () => refreshResponse(++sequence === 1 ? rotated : rotated + "-again"));
    const abort = new AbortController();
    abort.abort();
    await expect(operations.verify(action(pin), abort.signal)).rejects.toBeDefined();
    await expect(operations.verify({ ...action(pin), requestBudget: 0 })).rejects.toBeDefined();
    expect(exchanges).toHaveBeenCalledTimes(0);
    const first = await operations.verify(action(pin));
    t.advance(29_999);
    await expect(operations.verify(action(first.binding))).resolves.toMatchObject({ target: verifyTarget });
    expect(exchanges).toHaveBeenCalledTimes(1);
    t.advance(1);
    const next = await operations.verify(action(first.binding));
    expect(next.binding.credentialVersion).not.toBe(first.binding.credentialVersion);
    expect(exchanges).toHaveBeenCalledTimes(2);
    t.send.mockClear();
    await expect(operations.verify({ ...action(next.binding), requestBudget: 1 })).rejects.toBeDefined();
    expect(t.send).toHaveBeenCalledTimes(1);
  } finally { await t.f.close(); }
}, 30_000);

type TestFixture = Awaited<ReturnType<typeof fixture>>;
type Api = Awaited<ReturnType<TestFixture["attach"]>>["api"];

async function exchangeGrant(t: TestFixture, profile: AtlassianOAuthProfile = "jira") {
  const ready = await t.initialize(profile);
  const handle = await ready.service.stageCallback(t.f.actor.organisationId, ready.query);
  const admitted = await ready.api.continueCallback(handle);
  expect(admitted).toMatchObject({ progress: "site_selection", cloudId: null, accountId: null });
  expect(await t.f.db.collection("connector_credentials").countDocuments()).toBe(0);
  return { ...ready, admitted };
}

async function stored(t: TestFixture) {
  const raw = await t.f.db.collection("atlassian_oauth_attempts").findOne({ status: "stored" });
  expect(raw).not.toBeNull();
  return reference.parse(raw?.grant?.ref);
}

async function selectSite(api: Api, status: AtlassianSetupStatus, siteId = cloudId, op = "select-site") {
  return api.selectSite({ ...command(status, op), cloudId: siteId });
}

function noDisclosure(value: unknown) {
  const output = JSON.stringify(value);
  for (const privateValue of [secret, access, refresh, code]) expect(output).not.toContain(privateValue);
}

it("rejects Managed authority and gives only the authenticated Independent owner idempotent setup creation", async () => {
  const t = await fixture();
  try {
    const { api } = await t.attach();
    const input = { operationId: "create", profile: "jira" };
    await expect(api.create(input)).rejects.toMatchObject({ code: "not_found" });
    await t.independent();
    const [first, second] = await Promise.all([api.create(input), api.create(input)]);
    expect(second).toEqual(first);
    await expect(api.create({ ...input, profile: "confluence-spaces" })).rejects.toMatchObject({ code: "conflict" });
    const sameWorker = await t.attach();
    const wrongOrg = await sameWorker.service.authenticate("elsewhere", t.f.actor.workspaceId, t.proof).catch(() => null);
    expect(wrongOrg).toBeNull();
    const wrongWorkspace = await sameWorker.service.authenticate(t.f.actor.organisationId, "wrong-workspace", t.proof);
    await expect(wrongWorkspace.status({ id: first.id })).rejects.toMatchObject({ code: "not_found" });
    expect(await t.f.db.collection("atlassian_connector_setups").countDocuments()).toBe(1);
    expect(t.send).not.toHaveBeenCalled();
  } finally { await t.f.close(); }
}, 30_000);

it("consumes a session-bound callback only once across independent repository instances", async () => {
  const t = await fixture();
  const independent = await openChild(t.f.database);
  try {
    const { api, service, query, created, begun } = await t.initialize();
    const fresh = await t.attach(independent);
    const state = new URL(begun.authorizationUrl!).searchParams.get("state")!;
    const resumed = await fresh.api.begin(command(created, "consent"));
    expect(resumed.authorizationUrl).toBeNull();
    expect(resumed.setup).toEqual(begun.setup);
    const first = await service.stageCallback(t.f.actor.organisationId, query);
    const second = await fresh.service.stageCallback(t.f.actor.organisationId, query);
    const result = await Promise.allSettled([api.continueCallback(first), fresh.api.continueCallback(second)]);
    expect(result.filter(item => item.status === "fulfilled")).toHaveLength(1);
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(await t.f.db.collection("connector_credential_versions").countDocuments()).toBe(0);
    const winner = result.findIndex(item => item.status === "fulfilled");
    const value = result[winner];
    if (value?.status !== "fulfilled") throw new Error("Missing callback winner");
    await selectSite(winner === 0 ? api : fresh.api, value.value);
    const ref = await stored(t);
    expect(ref.store).toBe(testProvider === "mongodb" ? "mongodb" : "secrets-manager");
    await expect(fresh.service.stageCallback(t.f.actor.organisationId, query)).rejects.toMatchObject({ code: "not_found" });
    expect(await t.f.db.collection("connector_credential_versions").countDocuments()).toBe(1);
    const row = await t.f.db.collection("atlassian_oauth_attempts").findOne({});
    expect(JSON.stringify(row)).not.toContain(state);
    noDisclosure(row);
    noDisclosure(await t.f.db.collection("audit_events").find().toArray());
  } finally { await independent.close(); await t.f.close(); }
}, 30_000);

it("denies a different session, stale consent, an expired callback, and changed workspace mode with zero exchanges", async () => {
  const t = await fixture();
  try {
    const { api, service, query, begun } = await t.initialize();
    const local = t.f.actor;
    const handle = await service.stageCallback(local.organisationId, query);
    const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
    const otherProof = { sessionToken: Buffer.alloc(32, 71).toString("base64url"), csrfToken: Buffer.alloc(32, 73).toString("base64url") };
    const original = await t.f.db.collection("iam_sessions").findOne({ id: local.sessionId });
    if (!original) throw new Error("missing fixture session");
    const { _id: _originalId, ...copy } = original;
    await t.f.db.collection("iam_sessions").insertOne({ ...copy, id: "second-session",
      secretHash: digest(otherProof.sessionToken), csrfSecretHash: digest(otherProof.csrfToken) });
    const wrong = await service.authenticate(local.organisationId, local.workspaceId, otherProof);
    await expect(wrong.continueCallback(handle)).rejects.toMatchObject({ code: "not_found" });
    const replacement = await api.begin(command(begun.setup, "renew-consent"));
    await expect(api.continueCallback(handle)).rejects.toMatchObject({ code: "not_found" });
    const replacementQuery = t.callback(replacement.authorizationUrl);
    const second = await service.stageCallback(local.organisationId, replacementQuery);
    await t.f.db.collection("workspace_modes").updateOne({}, { $set: { mode: "managed" }, $inc: { authorityRevision: 1 } });
    await expect(api.continueCallback(second)).rejects.toMatchObject({ code: "not_found" });
    await t.independent();
    t.advance(600000);
    await expect(service.stageCallback(local.organisationId, replacementQuery)).rejects.toMatchObject({ code: "not_found" });
    expect(t.send).not.toHaveBeenCalled();
  } finally { await t.f.close(); }
}, 30_000);

it.each(["jira", "confluence-pages"] as const)("verifies selected %s metadata without publishing an active credential", async profile => {
  const t = await fixture();
  try {
    const { api, admitted } = await exchangeGrant(t, profile);
    const sites = await api.discoverSites(version(admitted));
    expect(sites.sites.map(site => site.cloudId)).toEqual([cloudId, secondCloud]);
    await expect(selectSite(api, admitted, "wrong-cloud", "wrong-site")).rejects.toMatchObject({ code: "site-inaccessible" });
    const bound = await selectSite(api, admitted);
    expect(bound).toMatchObject({ accountId, cloudId, progress: "resource_selection" });
    expect(await selectSite(api, admitted)).toEqual(bound);
    const selection = profile === "jira" ? { product: "jira", projectIds: [project.id] } :
      { product: "confluence", selection: { kind: "page-tree", spaceId: space.id, pageId: page.id } };
    const options = await api.discoverResources(version(bound), profile === "jira" ? undefined : {
      spaceId: space.id, pageId: page.id
    });
    expect(options.complete).toBe(true);
    expect(options.product === "jira" ? options.projects : options.page).toEqual(
      profile === "jira" ? [project] : { id: page.id, spaceId: space.id, parentId: null, version: 4 });
    const selected = await api.selectResources({ ...command(bound, "select-resources"), selection });
    await expect(api.selectResources({ ...command(bound, "stale"), selection })).rejects.toMatchObject({ code: "conflict" });
    const verified = await api.verify(command(selected, "verify"));
    expect(verified).toMatchObject({ progress: "verified_inactive", selection });
    expect(await api.verify(command(selected, "verify"))).toEqual(verified);
    const ref = await stored(t);
    const persisted = await t.f.db.collection("atlassian_connector_setups").findOne({ id: verified.id });
    expect(persisted?.evidence).toMatchObject({ credential: ref, accessRevision: verified.accessRevision,
      setupRevision: verified.setupRevision });
    if (profile !== "jira") expect(persisted?.evidence?.observation?.page?.observation).toBe("tree-root-metadata-visible");
    const credential = await t.f.db.collection("connector_credentials").findOne({ credentialId: ref.credentialId });
    expect(credential).toMatchObject({ activeVersion: null, revokedAt: null, revision: 0, pendingAtlassian: true });
    const binding = credentialBinding.parse(credential?.binding);
    for (const purpose of ["interactive", "background"] as const) {
      await expect(t.f.service.active(t.f.actor, binding, {
        providerResourceId: profile === "jira" ? project.id : page.id,
        region: null, capability: "read", credentialVersion: 0, purpose
      })).rejects.toMatchObject({ code: "not_found" });
    }
    expect(await t.f.db.collection("connector_activations").countDocuments({ id: verified.id })).toBe(0);
    noDisclosure([sites, options, verified, persisted]);
    const changed = await selectSite(api, verified, secondCloud, "change-site");
    expect(changed).toMatchObject({ cloudId: secondCloud, selection: null, verifiedAt: null, progress: "resource_selection" });
    expect((await t.f.db.collection("atlassian_connector_setups").findOne({ id: verified.id }))?.evidence).toBeNull();
    const abandoned = await api.abandon(command(changed, "abandon"));
    expect(abandoned).toMatchObject({ progress: "abandoned", retirement: "due" });
    const retired = await api.retire(command(abandoned, "retire"));
    expect(retired).toMatchObject({ progress: "abandoned", retirement: "scheduled" });
    expect(await api.retire(command(abandoned, "retire"))).toEqual(retired);
    expect(await t.f.db.collection("connector_credentials").findOne({ credentialId: ref.credentialId })).toMatchObject({
      activeVersion: null, cleanup: "scheduled", revision: 1
    });
  } finally { await t.f.close(); }
}, 30_000);

it("retains a canonical admission when acknowledgement is lost and requires new consent after worker restart", async () => {
  const t = await fixture();
  const independent = await openChild(t.f.database);
  try {
    const { api, service, begun, query } = await t.initialize();
    const handle = await service.stageCallback(t.f.actor.organisationId, query);
    const exchanged = await api.continueCallback(handle);
    vi.spyOn(MongoAtlassianSetup.prototype, "confirmAdmission").mockRejectedValueOnce(new Error("synthetic-lost-ack"));
    await expect(selectSite(api, exchanged)).rejects.toThrow("synthetic-lost-ack");
    const restarted = await t.attach(independent);
    const pending = await restarted.api.status({ id: begun.setup.id });
    expect(pending.progress).toBe("material_recovery_required");
    const recovered = await restarted.api.recover(command(pending, "recover"));
    expect(recovered.progress).toBe("reauthorization_required");
    expect(await restarted.api.recover(command(pending, "recover"))).toEqual(recovered);
    expect(await stored(t)).toMatchObject({ organisationId: t.f.actor.organisationId });
    expect(t.send).toHaveBeenCalledTimes(3);
  } finally { vi.restoreAllMocks(); await independent.close(); await t.f.close(); }
}, 30_000);

it("recovers an exact provider write after an interrupted storage acknowledgement", async () => {
  const t = await fixture();
  const independent = await openChild(t.f.database);
  try {
    const compose = provider.composeStorage;
    vi.spyOn(provider, "composeStorage").mockImplementationOnce(async (...args) => {
      const storage = await compose(...args);
      return { ...storage, writer: async () => {
        const writer = await storage.writer();
        return { ...writer, store: async (...params: Parameters<typeof writer.store>) => {
          await writer.store(...params);
          throw new Error("synthetic-write-ack-lost");
        } };
      } };
    });
    const { api, service, begun, query } = await t.initialize();
    const handle = await service.stageCallback(t.f.actor.organisationId, query);
    const exchanged = await api.continueCallback(handle);
    await expect(selectSite(api, exchanged)).rejects.toMatchObject({ code: "unknown-outcome" });
    const { api: restarted } = await t.attach(independent);
    const pending = await restarted.status({ id: begun.setup.id });
    expect(pending.progress).toBe("material_recovery_required");
    await expect(restarted.recover(command(pending, "repair-receipt"))).resolves.toMatchObject({ progress: "reauthorization_required" });
    const ref = await stored(t);
    expect(await t.f.db.collection("connector_credential_versions").countDocuments({ credentialId: ref.credentialId })).toBe(1);
    expect(t.send).toHaveBeenCalledTimes(3);
  } finally { vi.restoreAllMocks(); await independent.close(); await t.f.close(); }
}, 30_000);

it("blocks material submitted outside callback provenance and rejects cross-provider references", async () => {
  const t = await fixture();
  try {
    const { api, admitted } = await exchangeGrant(t);
    const bound = await selectSite(api, admitted);
    const ref = await stored(t);
    const ports = await fixturePorts(t.f.runtime);
    try {
      await expect(t.f.service.submit(t.f.actor, {
        ...t.f.binding, provider: "jira", authentication: "atlassian-delegated-oauth",
        connectorId: admitted.id, workspaceId: t.f.actor.workspaceId, ownerId: t.f.actor.principalId
      }, { connectorId: admitted.id, operationId: "forged", expectedRevision: 0, expiresAt: null }, {
        authentication: "atlassian-delegated-oauth", grantVersion: 2, refreshToken: refresh
      }, ports.writer, ports.inspector)).rejects.toMatchObject({ code: "invalid_input" });
      await expect(ports.reader.readExact({ ...ref, store: ref.store === "mongodb" ? "secrets-manager" : "mongodb" },
        "atlassian-delegated-oauth")).rejects.toThrow();
    } finally { ports.writer.close(); ports.reader.close(); ports.inspector.close(); ports.cleanup.close(); }
    const operation = await t.f.db.collection("connector_credential_operations").findOne({ credentialId: ref.credentialId });
    expect(operation?.ref?.versionId).toBe(ref.versionId);
    const changed = versionReference(t.f.binding, "unrelated", testProvider);
    await t.f.db.collection("connector_credential_operations").updateOne({ credentialId: ref.credentialId }, { $set: { ref: changed } });
    await expect(api.discoverSites(version(bound))).rejects.toThrow();
    expect(t.send).toHaveBeenCalledTimes(3);
  } finally { await t.f.close(); }
}, 30_000);

it("resolves concurrent site and resource selection through exact setup revisions", async () => {
  const t = await fixture();
  const other = await openChild(t.f.database);
  try {
    const { admitted, api } = await exchangeGrant(t);
    const race = await Promise.allSettled([selectSite(api, admitted), selectSite(api, admitted, secondCloud, "select-second")]);
    const successful = race.filter(item => item.status === "fulfilled");
    expect(successful).toHaveLength(1);
    const status = await api.status({ id: admitted.id });
    const selection = { product: "jira", projectIds: [project.id] };
    const writing = await Promise.allSettled(["select-a", "select-b"].map(operationId =>
      api.selectResources({ ...command(status, operationId), selection })));
    expect(writing.filter(item => item.status === "fulfilled")).toHaveLength(1);
    const restarted = await t.attach(other);
    const saved = await restarted.api.status({ id: status.id });
    expect(saved).toMatchObject({ accessRevision: status.accessRevision + 1, selection });
    await expect(restarted.api.verify(command(saved, "verify-without-access"))).rejects.toMatchObject({ code: "expired-credential" });
  } finally { await other.close(); await t.f.close(); }
}, 30_000);


type Reservation = Parameters<MongoAtlassianGrantRegistry["acquire"]>[0];
type Attempt = Parameters<typeof atlassianReservation>[0];

it("tombstones an abandoned intent before a delayed acquisition can restore authority", async () => {
  const t = await fixture(), independent = await openChild(t.f.database);
  const entered = deferred<Reservation>(), unblock = deferred<void>();
  try {
    const { api, admitted } = await exchangeGrant(t);
    const original = MongoAtlassianGrantRegistry.prototype.acquire;
    vi.spyOn(MongoAtlassianGrantRegistry.prototype, "acquire").mockImplementationOnce(async function (this: MongoAtlassianGrantRegistry, reservation) {
      entered.resolve(reservation);
      await unblock.promise;
      return original.call(this, reservation);
    });
    const selecting = selectSite(api, admitted).catch((error: unknown) => error);
    const reservation = await entered.promise, restarted = await t.attach(independent);
    expect(await t.f.db.collection("atlassian_oauth_attempts").findOne({ id: reservation.attemptId }))
      .toMatchObject({ status: "exchanged", reservation: { candidate: { accountId } }, grant: null });
    const abandoned = await restarted.api.abandon(command(admitted, "abandon-intent"));
    expect(abandoned).toMatchObject({ progress: "abandoned", retirement: "due" });
    const cleanup = command(abandoned, "cleanup-before-acquire");
    const terminal = await restarted.api.recoverRetirement(cleanup);
    expect(terminal).toMatchObject({ retirement: "scheduled", cloudId: null });
    unblock.resolve();
    expect(await selecting).toMatchObject({ code: "authority-denied" });
    await expect(new MongoAtlassianGrantRegistry(independent).acquire(reservation)).resolves.toBe("closed");
    expect(await restarted.api.recoverRetirement(cleanup)).toEqual(terminal);
    expect(await t.f.db.collection("atlassian_grant_reservations").findOne({ id: reservation.generation }))
      .toMatchObject({ kind: "closed", attemptId: reservation.attemptId, generation: reservation.generation });
    expect(await t.f.db.collection("atlassian_grant_reservations").countDocuments({ kind: "owner" })).toBe(0);
    expect(await t.f.db.collection("connector_credentials").countDocuments()).toBe(0);
    expect(t.send).toHaveBeenCalledTimes(3);
  } finally { unblock.resolve(); vi.restoreAllMocks(); await independent.close(); await t.f.close(); }
}, 30_000);

it("reconciles an exact generation if abandoned after registry acquisition and before admission", async () => {
  const t = await fixture(), independent = await openChild(t.f.database);
  const held = deferred<void>(), unblock = deferred<void>();
  try {
    const { api, admitted } = await exchangeGrant(t);
    const createIntent = MongoAtlassianSetup.prototype.startAdmission;
    vi.spyOn(MongoAtlassianSetup.prototype, "startAdmission").mockImplementationOnce(async function (this: MongoAtlassianSetup, ...args) {
      held.resolve();
      await unblock.promise;
      return createIntent.apply(this, args);
    });
    const selection = selectSite(api, admitted).catch((error: unknown) => error);
    await held.promise;
    const reopened = await t.attach(independent);
    expect(await t.f.db.collection("atlassian_grant_reservations").countDocuments({ kind: "owner" })).toBe(1);
    const abandoned = await reopened.api.abandon(command(admitted, "abandon-held"));
    expect((await reopened.api.retire(command(abandoned, "retire-held"))).retirement).toBe("scheduled");
    unblock.resolve();
    expect(await selection).toMatchObject({ code: "conflict" });
    expect(await t.f.db.collection("atlassian_grant_reservations").countDocuments({ kind: "owner" })).toBe(0);
    expect(await t.f.db.collection("connector_credential_operations").countDocuments()).toBe(0);
    await expect(selectSite(api, admitted)).rejects.toMatchObject({ code: "conflict" });
    expect(t.send).toHaveBeenCalledTimes(3);
  } finally { unblock.resolve(); vi.restoreAllMocks(); await independent.close(); await t.f.close(); }
}, 30_000);

it("reuses the same acquired generation after a lost registry acknowledgement", async () => {
  const t = await fixture();
  try {
    const { api, admitted } = await exchangeGrant(t);
    const original = MongoAtlassianGrantRegistry.prototype.acquire;
    vi.spyOn(MongoAtlassianGrantRegistry.prototype, "acquire").mockImplementationOnce(async function (this: MongoAtlassianGrantRegistry, candidate) {
      expect(await original.call(this, candidate)).toBe("held");
      throw new Error("synthetic-registry-ack-lost");
    });
    await expect(selectSite(api, admitted)).rejects.toThrow("synthetic-registry-ack-lost");
    const before = await t.f.db.collection("atlassian_grant_reservations").findOne({ kind: "owner" });
    expect(before).not.toBeNull();
    expect(await t.f.db.collection("connector_credentials").countDocuments()).toBe(0);
    const status = await api.recover(command(admitted, "recover-grant"));
    expect(status).toMatchObject({ accountId, cloudId, progress: "resource_selection" });
    expect(await selectSite(api, admitted)).toEqual(status);
    expect(await t.f.db.collection("atlassian_grant_reservations").findOne({ kind: "owner" })).toEqual(before);
    expect(await t.f.db.collection("connector_credential_operations").countDocuments()).toBe(1);
    expect(await t.f.db.collection("audit_events").countDocuments({ action: "credential:admitted" })).toBe(1);
    expect(t.send).toHaveBeenCalledTimes(3);
  } finally { vi.restoreAllMocks(); await t.f.close(); }
}, 30_000);

it("makes concurrent identical acquisitions across registry connections idempotent", async () => {
  const t = await fixture(), independent = await openChild(t.f.database);
  const entered = deferred<Reservation>(), unblock = deferred<void>();
  try {
    const { api, admitted } = await exchangeGrant(t);
    const original = MongoAtlassianGrantRegistry.prototype.acquire;
    vi.spyOn(MongoAtlassianGrantRegistry.prototype, "acquire").mockImplementationOnce(async function (this: MongoAtlassianGrantRegistry, candidate) {
      entered.resolve(candidate);
      await unblock.promise;
      return original.call(this, candidate);
    });
    const choosing = selectSite(api, admitted).catch((error: unknown) => error);
    const candidate = await entered.promise;
    const first = new MongoAtlassianGrantRegistry(t.f.runtime), second = new MongoAtlassianGrantRegistry(independent);
    await expect(Promise.all([first.acquire(candidate), second.acquire(candidate)])).resolves.toEqual(["held", "held"]);
    expect(await t.f.db.collection("connector_credentials").countDocuments()).toBe(0);
    unblock.resolve();
    expect(await choosing).toMatchObject({ progress: "resource_selection" });
    expect(await t.f.db.collection("atlassian_grant_reservations").countDocuments({ kind: "owner" })).toBe(1);
    expect(await t.f.db.collection("connector_credential_versions").countDocuments()).toBe(1);
    expect(await t.f.db.collection("audit_events").countDocuments({ action: "credential:admitted" })).toBe(1);
  } finally { unblock.resolve(); vi.restoreAllMocks(); await independent.close(); await t.f.close(); }
}, 30_000);


it("reconciles a historical material retirement and preserves the successor during stale release", async () => {
  const t = await fixture(), reopened = await openChild(t.f.database);
  try {
    const { api, admitted, service } = await exchangeGrant(t);
    const first = await selectSite(api, admitted);
    const refA = await stored(t);
    const oldAttempt = await t.f.db.collection<Attempt>("atlassian_oauth_attempts").findOne({ status: "stored" });
    if (!oldAttempt) throw new Error("Missing predecessor attempt");
    const predecessor = atlassianReservation(oldAttempt);
    if (!predecessor) throw new Error("Missing predecessor reservation");
    const release = MongoAtlassianGrantRegistry.prototype.release;
    vi.spyOn(MongoAtlassianGrantRegistry.prototype, "release").mockImplementationOnce(async function (this: MongoAtlassianGrantRegistry, candidate) {
      await release.call(this, candidate);
      throw new Error("synthetic-release-ack-lost");
    });
    await expect(api.retire(command(first, "retire-predecessor"))).rejects.toThrow("synthetic-release-ack-lost");
    const retiredMaterial = await t.f.db.collection("connector_credentials").findOne({ credentialId: refA.credentialId });
    expect(retiredMaterial).toMatchObject({ cleanup: "scheduled", activeVersion: null, revision: 1 });
    const awaitingCleanup = await api.status({ id: first.id });
    expect(awaitingCleanup).toMatchObject({ progress: "reauthorization_required", retirement: "due" });
    const next = await api.begin(command(awaitingCleanup, "next-consent"));
    const handle = await service.stageCallback(t.f.actor.organisationId, t.callback(next.authorizationUrl));
    const successorExchange = await api.continueCallback(handle);
    const bound = await selectSite(api, successorExchange, cloudId, "successor-site");
    const selected = await api.selectResources({
      ...command(bound, "successor-projects"), selection: { product: "jira", projectIds: [project.id] }
    });
    const verified = await api.verify(command(selected, "successor-verification"));
    const proofBefore = (await t.f.db.collection("atlassian_connector_setups").findOne({ id: verified.id }))?.evidence;
    const successor = await t.f.db.collection("atlassian_grant_reservations").findOne({ kind: "owner" });
    expect(successor?.generation).not.toBe(predecessor.generation);
    const restarted = await t.attach(reopened);
    const cleanup = command(verified, "historical-recovery");
    expect(await restarted.api.recoverRetirement(cleanup)).toEqual({ ...verified, retirement: "scheduled" });
    expect(await restarted.api.recoverRetirement(cleanup)).toEqual({ ...verified, retirement: "scheduled" });
    const registry = new MongoAtlassianGrantRegistry(reopened);
    await registry.release(predecessor);
    await expect(registry.acquire(predecessor)).resolves.toBe("closed");
    expect(await t.f.db.collection("atlassian_grant_reservations").findOne({ kind: "owner" })).toEqual(successor);
    expect(await t.f.db.collection("atlassian_oauth_attempts").findOne({ id: oldAttempt.id })).toMatchObject({ status: "retired" });
    expect((await t.f.db.collection("atlassian_connector_setups").findOne({ id: verified.id }))?.evidence).toEqual(proofBefore);
    expect(await t.f.db.collection("connector_credentials").countDocuments({ revokedAt: null })).toBe(1);
  } finally { vi.restoreAllMocks(); await reopened.close(); await t.f.close(); }
}, 30_000);

it("recoverably releases an acquired reservation when a worker restarts before admission", async () => {
  const t = await fixture(), independent = await openChild(t.f.database);
  try {
    const { api, admitted, query } = await exchangeGrant(t);
    vi.spyOn(MongoAtlassianSetup.prototype, "startAdmission").mockRejectedValueOnce(new Error("synthetic-before-storage"));
    await expect(selectSite(api, admitted)).rejects.toThrow("synthetic-before-storage");
    const reopened = await t.attach(independent);
    const pending = await reopened.api.status({ id: admitted.id });
    expect(pending.progress).toBe("site_selection");
    const recovered = await reopened.api.recover(command(pending, "pre-admission-recovery"));
    expect(recovered).toMatchObject({ progress: "reauthorization_required", retirement: "scheduled" });
    expect(await reopened.api.recover(command(pending, "pre-admission-recovery"))).toEqual(recovered);
    await expect(reopened.service.stageCallback(t.f.actor.organisationId, query)).rejects.toMatchObject({ code: "not_found" });
    expect(await t.f.db.collection("atlassian_grant_reservations").countDocuments({ kind: "owner" })).toBe(0);
    expect(await t.f.db.collection("connector_credential_operations").countDocuments()).toBe(0);
    expect(t.send).toHaveBeenCalledTimes(3);
  } finally { vi.restoreAllMocks(); await independent.close(); await t.f.close(); }
}, 30_000);

it.each(["unavailable", "obsolete-generation", "policy-withdrawn"] as const)(
  "fails closed on %s at the canonical storage boundary", async failure => {
    const t = await fixture();
    try {
      const { api, admitted } = await exchangeGrant(t);
      const start = MongoAtlassianSetup.prototype.startAdmission;
      vi.spyOn(MongoAtlassianSetup.prototype, "startAdmission").mockImplementationOnce(async function (this: MongoAtlassianSetup, ...args) {
        const prepared = await start.apply(this, args);
        const attempt = await t.f.db.collection<Attempt>("atlassian_oauth_attempts").findOne({ status: "admitting" });
        if (!attempt) throw new Error("Missing admission attempt");
        const reservation = atlassianReservation(attempt);
        if (!reservation) throw new Error("Missing grant reservation");
        if (failure === "obsolete-generation") await new MongoAtlassianGrantRegistry(t.f.runtime).release(reservation);
        if (failure === "unavailable") {
          vi.spyOn(MongoAtlassianGrantRegistry.prototype, "assertHeld").mockRejectedValueOnce(new Error("synthetic-registry-unavailable"));
        }
        if (failure === "policy-withdrawn") {
          await t.f.db.collection("iam_organisations").updateOne({}, {
            $set: { "connectorPolicy.allowIndependentConnectors": false }, $inc: { revision: 1 }
          });
        }
        return prepared;
      });
      await expect(selectSite(api, admitted)).rejects.toThrow();
      expect(await t.f.db.collection("connector_credentials").countDocuments()).toBe(0);
      expect(await t.f.db.collection("connector_credential_operations").countDocuments()).toBe(0);
      expect(await t.f.db.collection("connector_credential_versions").countDocuments()).toBe(0);
      expect(t.send).toHaveBeenCalledTimes(3);
    } finally { vi.restoreAllMocks(); await t.f.close(); }
  }, 30_000
);

it.each(["reservation", "admitting", "stored"] as const)(
  "releases exact %s custody after Independent connector policy withdrawal", async stage => {
    const t = await fixture(), independent = await openChild(t.f.database);
    try {
      const { api, admitted } = await exchangeGrant(t);
      const withdraw = () => t.f.db.collection("iam_organisations").updateOne({}, {
        $set: { "connectorPolicy.allowIndependentConnectors": false }, $inc: { revision: 1 }
      });
      if (stage === "reservation") {
        const acquire = MongoAtlassianGrantRegistry.prototype.acquire;
        vi.spyOn(MongoAtlassianGrantRegistry.prototype, "acquire").mockImplementationOnce(async function (this: MongoAtlassianGrantRegistry, reservation) {
          const result = await acquire.call(this, reservation);
          await withdraw();
          return result;
        });
        await expect(selectSite(api, admitted)).rejects.toMatchObject({ code: "not_found" });
      } else if (stage === "admitting") {
        const start = MongoAtlassianSetup.prototype.startAdmission;
        vi.spyOn(MongoAtlassianSetup.prototype, "startAdmission").mockImplementationOnce(async function (this: MongoAtlassianSetup, ...args) {
          const result = await start.apply(this, args);
          await withdraw();
          return result;
        });
        await expect(selectSite(api, admitted)).rejects.toMatchObject({ code: "not_found" });
      } else {
        await selectSite(api, admitted);
        await withdraw();
      }
      const owner = await t.f.db.collection("atlassian_grant_reservations").findOne({ kind: "owner" });
      expect(owner).not.toBeNull();
      const { api: reopened, service } = await t.attach(independent);
      const pending = await reopened.status({ id: admitted.id });
      if (stage === "admitting") expect(pending.progress).toBe("material_recovery_required");
      const wrongWorkspace = await service.authenticate(t.f.actor.organisationId, "wrong-workspace", t.proof);
      await expect(wrongWorkspace.retire(command(pending, "wrong-workspace-cleanup"))).rejects.toMatchObject({ code: "not_found" });
      await expect(reopened.begin(command(pending, "policy-blocks-consent"))).rejects.toMatchObject({ code: "not_found" });
      await expect(reopened.discoverSites(version(pending))).rejects.toMatchObject({ code: "not_found" });
      if (stage !== "stored") {
        const cleanup = command(pending, "withdraw-reservation");
        const result = await reopened.retire(cleanup);
        expect(result).toMatchObject({ progress: "reauthorization_required", retirement: "scheduled" });
        expect(await reopened.retire(cleanup)).toEqual(result);
        expect(await t.f.db.collection("connector_credentials").countDocuments()).toBe(0);
        expect(await t.f.db.collection("connector_credential_operations").countDocuments()).toBe(0);
      } else {
        const abandoned = await reopened.abandon(command(pending, "withdraw-stored-grant"));
        expect(abandoned).toMatchObject({ progress: "abandoned", retirement: "due" });
        const cleanup = command(abandoned, "reconcile-withdrawn-grant");
        const result = await reopened.recoverRetirement(cleanup);
        expect(result).toMatchObject({ progress: "abandoned", retirement: "scheduled" });
        expect(await reopened.recoverRetirement(cleanup)).toEqual(result);
        expect(await t.f.db.collection("connector_credentials").findOne({})).toMatchObject({
          activeVersion: null, cleanup: "scheduled", revision: 1
        });
      }
      expect(await t.f.db.collection("atlassian_grant_reservations").findOne({ id: owner?.generation }))
        .toMatchObject({ kind: "closed", attemptId: owner?.attemptId });
      expect(await t.f.db.collection("atlassian_grant_reservations").countDocuments({ kind: "owner" })).toBe(0);
      expect(t.send).toHaveBeenCalledTimes(3);
    } finally { vi.restoreAllMocks(); await independent.close(); await t.f.close(); }
  }, 30_000
);

it("recovers a later historical obligation while an earlier provider write remains unobserved", async () => {
  const t = await fixture(), independent = await openChild(t.f.database);
  try {
    const compose = provider.composeStorage;
    let firstWrite = true;
    vi.spyOn(provider, "composeStorage").mockImplementationOnce(async (...args) => {
      const storage = await compose(...args);
      return { ...storage, writer: async () => {
        const writer = await storage.writer();
        return { ...writer, store: async (...params: Parameters<typeof writer.store>) => {
          if (firstWrite) {
            firstWrite = false;
            throw new Error("synthetic-interrupted-before-write");
          }
          return writer.store(...params);
        } };
      } };
    });
    const { api, admitted, service } = await exchangeGrant(t);
    await expect(selectSite(api, admitted)).rejects.toMatchObject({ code: "unknown-outcome" });
    const unobserved = await api.status({ id: admitted.id });
    expect(unobserved).toMatchObject({ accountId: null, progress: "material_recovery_required" });
    const waiting = await api.retire(command(unobserved, "withdraw-unobserved"));
    expect(waiting).toMatchObject({ progress: "reauthorization_required", retirement: "due" });
    const predecessor = await t.f.db.collection<Attempt>("atlassian_oauth_attempts").findOne({ status: "retiring" });
    if (!predecessor) throw new Error("Missing retiring attempt");

    const otherAccount = "second-consenting-account";
    t.send.mockImplementation(async (url, init) =>
      url.pathname.endsWith("/myself") ? Response.json({ accountId: otherAccount, active: true }) : response(url, init));
    const begun = await api.begin(command(waiting, "second-account-consent"));
    const handle = await service.stageCallback(t.f.actor.organisationId, t.callback(begun.authorizationUrl));
    const exchanged = await api.continueCallback(handle);
    const bound = await selectSite(api, exchanged, cloudId, "bind-second-account");
    expect(bound).toMatchObject({ accountId: otherAccount, progress: "resource_selection" });
    const successor = await t.f.db.collection<Attempt>("atlassian_oauth_attempts").findOne({ status: "stored" });
    const oldReservation = atlassianReservation(predecessor);
    const newReservation = successor && atlassianReservation(successor);
    if (!successor?.grant || !oldReservation || !newReservation) throw new Error("Missing recovery fixtures");
    expect(newReservation.grantKey).not.toBe(oldReservation.grantKey);

    const abandoned = await api.abandon(command(bound, "abandon-two-obligations"));
    expect(abandoned).toMatchObject({ progress: "abandoned", retirement: "due" });
    expect(await t.f.db.collection("atlassian_connector_setups").findOne({ id: abandoned.id }))
      .toMatchObject({ retirementCursor: predecessor.id });
    const { api: reopened } = await t.attach(independent);
    const recovery = command(abandoned, "scan-after-restart");
    const settled = await reopened.recoverRetirement(recovery);
    expect(settled.retirement).toBe("due");
    expect(await reopened.recoverRetirement(recovery)).toEqual(settled);
    expect(await t.f.db.collection("atlassian_oauth_attempts").findOne({ id: successor.id }))
      .toMatchObject({ status: "retired" });
    expect(await t.f.db.collection("atlassian_grant_reservations").findOne({ id: newReservation.generation }))
      .toMatchObject({ kind: "closed" });
    expect(await t.f.db.collection("connector_credentials").findOne({ credentialId: successor.grant.ref.credentialId }))
      .toMatchObject({ cleanup: "scheduled", activeVersion: null });
    expect((await reopened.recoverRetirement(command(abandoned, "retry-unobserved-predecessor"))).retirement).toBe("due");
    expect(await t.f.db.collection("atlassian_oauth_attempts").findOne({ id: predecessor.id }))
      .toMatchObject({ status: "retiring" });
    expect(await t.f.db.collection("atlassian_grant_reservations").findOne({ id: oldReservation.grantKey }))
      .toMatchObject({ kind: "owner", generation: oldReservation.generation });
    expect(t.send).toHaveBeenCalledTimes(6);
  } finally { vi.restoreAllMocks(); await independent.close(); await t.f.close(); }
}, 30_000);

it("loses volatile authority on expiry and never chooses a site or writes refresh material automatically", async () => {
  const t = await fixture();
  try {
    const { api, admitted } = await exchangeGrant(t);
    t.advance(600_000);
    await expect(api.discoverSites(version(admitted))).rejects.toMatchObject({ code: "expired-credential" });
    await expect(selectSite(api, admitted)).rejects.toMatchObject({ code: "expired-credential" });
    const recovered = await api.recover(command(admitted, "expired-before-site"));
    expect(recovered).toMatchObject({ progress: "reauthorization_required", cloudId: null });
    expect(await t.f.db.collection("connector_credentials").countDocuments()).toBe(0);
    expect(await t.f.db.collection("atlassian_grant_reservations").countDocuments()).toBe(0);
    expect(t.send).toHaveBeenCalledTimes(1);
  } finally { await t.f.close(); }
}, 30_000);

it("preserves scoped Confluence spaces selection without granting page discovery", async () => {
  const t = await fixture();
  try {
    const { api, admitted } = await exchangeGrant(t, "confluence-spaces");
    const bound = await selectSite(api, admitted);
    await expect(api.discoverResources(version(bound), { spaceId: space.id, pageId: page.id }))
      .rejects.toMatchObject({ code: "insufficient-scope" });
    const selected = await api.selectResources({ ...command(bound, "only-spaces"),
      selection: { product: "confluence", selection: { kind: "spaces", spaceIds: [space.id] } } });
    const verified = await api.verify(command(selected, "verify-spaces"));
    expect(verified.progress).toBe("verified_inactive");
    expect(t.send.mock.calls.filter(([url]) => url.pathname.includes("/pages/"))).toHaveLength(0);
  } finally { await t.f.close(); }
}, 30_000);

it("denies a second local tenant a conflicting grant reservation on the same app and account", async () => {
  const first = await fixture(), second = await fixture();
  const shared = await testDatabase();
  try {
    const bind = async (t: TestFixture) => {
      await t.independent();
      const { service, api } = await t.attach(t.f.runtime, shared.runtime);
      const pending = await api.create({ operationId: "create", profile: "jira" });
      const begun = await api.begin(command(pending, "begin"));
      const handle = await service.stageCallback(t.f.actor.organisationId, t.callback(begun.authorizationUrl));
      const admitted = await api.continueCallback(handle);
      return selectSite(api, admitted);
    };
    const result = await Promise.allSettled([bind(first), bind(second)]);
    expect(result.filter(item => item.status === "fulfilled")).toHaveLength(1);
    expect(result.filter(item => item.status === "rejected")).toHaveLength(1);
    expect(await shared.db.collection("atlassian_grant_reservations").countDocuments({ kind: "owner" })).toBe(1);
    expect(await shared.db.collection("atlassian_grant_reservations").countDocuments({ kind: "held" })).toBe(1);
    expect(await shared.db.collection("atlassian_grant_reservations").countDocuments({ kind: "closed" })).toBe(1);
    const failed = result.find(value => value.status === "rejected");
    expect(failed?.reason).toMatchObject({ code: "grant-conflict", message: "grant-conflict" });
    expect(first.send).toHaveBeenCalledTimes(3);
    expect(second.send).toHaveBeenCalledTimes(3);
    for (const collection of ["connector_credentials", "connector_credential_operations", "connector_credential_versions"]) {
      const counts = await Promise.all([first, second].map(t => t.f.db.collection(collection).countDocuments()));
      expect(counts.sort()).toEqual([0, 1]);
    }
  } finally { await shared.close(); await second.f.close(); await first.f.close(); }
}, 30_000);
