import { createHash } from "node:crypto";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { createAtlassianManagementHandler } from "../src/atlassian/management";
import { expect, it, vi } from "vitest";
import { applyMigrations, fingerprint, IamPlatform, IamState, migrationStatus, MongoAuditEvents, MongoExecutionPolicies, MongoExecutionStore, MongoExecutionTools, MongoGraphState, PersistenceError,
  verifyIndexes, type ExecutionAuthority } from "@agentcontext/adapters-mongodb";
import { atlassianReservation, MongoAtlassianGrantRegistry, MongoAtlassianSetup } from "@agentcontext/adapters-mongodb/atlassian-onboarding";
import { atlassianProductForProfile, jiraTaskCreationOAuthProfile, type AtlassianOAuthProfile, type AtlassianOperationalBinding,
  type AtlassianSetupStatus } from "@agentcontext/contracts/atlassian-onboarding";
import { IndependentJiraTaskCreationPreparationDto, IndependentJiraTaskEligibilityResultDto, IndependentJiraTaskMutationDto, IndependentJiraTaskPreparationDto,
  IndependentJiraTaskProposalDto } from "@agentcontext/contracts/jira-write";
import { CheckpointJsonDto, ExecutionCheckpointInputDto, ToolArgumentsDto } from "@agentcontext/contracts/execution";
import { ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";
import { AuditService, AuthorisationDeniedError, ConnectorGovernance, PlatformConflictError, PlatformNotFoundError } from "@agentcontext/application";
import { ProtectedToolGateway, ToolRegistry } from "@agentcontext/application/execution";
import type { AuthorisationService } from "@agentcontext/ports";
import { scopedAccess } from "../../api/src/durable-execution";
import { fenceCurrentPermission } from "../../api/src/current-iam";
import { atlassianJiraEvidence, jiraReadCatalogue, jiraReadVersion, type JiraReadId } from "@agentcontext/contracts/jira-reads";
import { canonicalJson, evaluateToolPolicies, independentJiraTaskCreation, jiraProjectId, sha256, type ModelJsonObject, type ToolDefinition, type ToolPermissionPolicy } from "@agentcontext/domain";
import { executionBudgetSnapshot, toolOperationKey } from "@agentcontext/domain/execution";
import { executionFixture } from "../../../packages/adapters-mongodb/test/execution-conformance";
import { jiraReadEffects, jiraReadRegistrations } from "../../api/src/jira-read-tools";
import { confluenceReadEffects, confluenceReadRegistrations } from "../../api/src/confluence-read-tools";
import { atlassianConfluenceEvidence, type ConfluenceReadId } from "@agentcontext/contracts/confluence-reads";
import { apiContract, type AtlassianManagementCommand } from "@agentcontext/contracts";
import { durableKnowledge } from "../../api/src/durable-knowledge";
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
const confluence = ["read:confluence-user", "read:space:confluence", "read:page:confluence", "read:hierarchical-content:confluence"];
const site = (id: string, scopes: string[]) => ({ id, name: "Same display name", url: "https://test.atlassian.net", scopes });
const token = () => Response.json({ access_token: access, token_type: "Bearer", refresh_token: refresh, expires_in: 3600 });
const project = { id: "12345678901234567890", key: "RENAMED", name: "Fixture project" };
const space = { id: "space-7", key: "RENAMED", name: "Fixture space", status: "current" };
const page = { id: "page-9", spaceId: space.id, parentId: null, version: { number: 4 }, status: "current", title: "Fixture root" };
const command = ({ id, setupRevision, accessRevision }: AtlassianSetupStatus, operationId: string) =>
  ({ id, setupRevision, accessRevision, operationId });
const version = ({ id, setupRevision, accessRevision }: AtlassianSetupStatus) => ({ id, setupRevision, accessRevision });

function response(url: URL, request: RequestInit) {
  if (url.href === "https://auth.atlassian.com/oauth/token") {
    expect(request.method).toBe("POST");
    expect(JSON.parse(String(request.body))).toMatchObject({ code, client_secret: secret, redirect_uri: application.redirectUri });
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
  return { f, attach, initialize, callback, independent, send, proof, testClock, advance: (ms: number) => { time += ms; } };
}


it.each(["jira", "confluence-spaces", "confluence-pages", "confluence-trees-v1"] as const)(
  "M6.10f protected HTTP onboarding, exact selection and retirement for %s", async profile => {
    const t = await fixture();
    let serial = 0;
    const origin = new URL(application.redirectUri);
    await t.independent();
    const { service } = await t.attach(t.f.runtime, t.f.runtime, {
      operationalFixtures: true, currentApplication: () => ({ ...application, profiles: [profile], grantRegistryDatabase: t.f.database })
    });
    const server = createServer(createAtlassianManagementHandler({
      workload: service, organisationId: t.f.actor.organisationId, fixtureAuthorizationCode: code, ids: { next: prefix => prefix + "-" + ++serial }
    }));
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("Missing fixture HTTP listener");
      const path = apiContract.listAtlassianSetups.path.replace(":id", t.f.actor.workspaceId);
      function http(path: string, command?: AtlassianManagementCommand, headers: Record<string, string> = {}) {
        return new Promise<{ status: number; body: string; location?: string }>((resolve, reject) => {
          const outgoing = request({ hostname: "127.0.0.1", port: (address as { port: number }).port, path,
            method: command ? "POST" : "GET", headers: { host: origin.host,
              cookie: "agentcontext_session=" + t.proof.sessionToken, ...(command && {
                "content-type": "application/json", origin: origin.origin, "x-csrf-token": t.proof.csrfToken
              }), ...headers } }, incoming => {
            incoming.setEncoding("utf8");
            let body = "";
            incoming.on("data", (chunk: string) => { body += chunk; });
            incoming.on("error", reject);
            incoming.on("end", () => resolve({ status: incoming.statusCode ?? 0, body,
              ...(incoming.headers.location && { location: incoming.headers.location }) }));
          });
          outgoing.on("error", reject);
          outgoing.end(command ? JSON.stringify(command) : undefined);
        });
      }

      async function operation(input: AtlassianManagementCommand) {
        const result = await http(path, input);
        expect(result.status, result.body).toBe(200);
        for (const protectedValue of [access, refresh, secret, code]) expect(result.body).not.toContain(protectedValue);
        return apiContract.operateAtlassianSetup.responses[200].parse(JSON.parse(result.body)).data;
      }

      async function setup(input: AtlassianManagementCommand) {
        const result = await operation(input);
        if (result.kind !== "setup") throw new Error("Missing canonical setup status");
        return result.setup;
      }

      const create = { operation: "create", operationId: "m610f-create", profile } as const;
      expect((await http(path, create, { origin: "https://untrusted.example.test" })).status).toBe(403);
      expect((await http(path, create, { "x-csrf-token": "z".repeat(43) })).status).toBe(403);
      const created = await setup(create);
      const begun = await operation({ operation: "begin", ...command(created, "m610f-consent") });
      if (begun.kind !== "authorization") throw new Error("Missing authorization start");
      const consent = new URL(begun.result.authorizationUrl!);
      expect(consent.origin).toBe(origin.origin);
      const providerPage = await http(consent.pathname + consent.search);
      expect(providerPage.body).toContain("Atlassian fixture consent");
      expect(providerPage.body).not.toContain(code);
      const callback = await http(consent.pathname + consent.search + "&decision=allow");
      expect(callback.status).toBe(303);
      expect(callback.location).not.toContain(code);
      const location = new URL(callback.location!);
      const handle = new URLSearchParams(location.hash.split("?")[1]).get("handle");
      expect(handle).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      const continuation = { operation: "continue-callback", handle: handle! } as const;
      expect((await http(path.replace("/workspace/", "/foreign/"), continuation)).status).toBe(403);
      const admitted = await setup(continuation);
      expect((await http(path, continuation)).status).toBe(403);

      const sites = await operation({ operation: "discover-sites", ...version(admitted) });
      expect(sites).toMatchObject({ kind: "sites", result: { sites: [{ cloudId }, { cloudId: secondCloud }] } });
      const account = await operation({ operation: "inspect-account", cloudId: secondCloud, ...version(admitted) });
      expect(account).toEqual({ kind: "account", result: { cloudId: secondCloud, accountId } });
      const selectSite = { operation: "select-site", ...command(admitted, "m610f-site"), cloudId: secondCloud } as const;
      expect((await http(path, { ...selectSite, accountId: "wrong-account" })).status).toBe(403);
      const selectedSite = await setup({ ...selectSite, accountId });
      expect(selectedSite).toMatchObject({ cloudId: secondCloud, accountId, selection: null, verifiedAt: null });

      const selection = profile === "jira" ? { product: "jira", projectIds: [project.id] } as const :
        profile === "confluence-spaces" ? { product: "confluence", selection: { kind: "spaces", spaceIds: [space.id] } } as const :
          { product: "confluence", selection: { kind: profile === "confluence-pages" ? "page" : "page-tree", spaceId: space.id, pageId: page.id } } as const;
      const pageCandidate = profile === "confluence-pages" || profile === "confluence-trees-v1" ? { page: { spaceId: space.id, pageId: page.id } } : {};
      const resources = await operation({ operation: "discover-resources", ...version(selectedSite), ...pageCandidate });
      expect(resources).toMatchObject({ kind: "resources", result: { product: selection.product, complete: true } });
      const selected = await setup({ operation: "select-resources", ...command(selectedSite, "m610f-select"),
        selection: structuredClone(selection) as import("@agentcontext/contracts/atlassian-verification").AtlassianSelection });
      expect((await http(path, { operation: "verify", ...command(selectedSite, "m610f-stale") })).status).toBe(409);
      const verified = await setup({ operation: "verify", ...command(selected, "m610f-verify") });
      expect(verified).toMatchObject({ progress: "verified_inactive", selection });
      const changed = await setup({ operation: "select-site", ...command(verified, "m610f-change-site"), cloudId, accountId });
      expect(changed).toMatchObject({ cloudId, selection: null, verifiedAt: null, progress: "resource_selection" });
      expect(changed.accessRevision).toBeGreaterThan(verified.accessRevision);
      const scoped = await setup({ operation: "select-resources", ...command(changed, "m610f-select-replacement"),
        selection: structuredClone(selection) as import("@agentcontext/contracts/atlassian-verification").AtlassianSelection });
      const reverified = await setup({ operation: "verify", ...command(scoped, "m610f-reverify") });
      const active = await setup({ operation: "activate", ...command(reverified, "m610f-activate") });
      expect(active.progress).toBe("operational");
      const list = await http(path);
      expect(apiContract.listAtlassianSetups.responses[200].parse(JSON.parse(list.body)).data.setups).toEqual([{ ...active, management: "available" }]);
      expect((await http(path.replace("/workspace/", "/foreign/"))).status).toBe(404);
      let retired = await setup({ operation: "retire", ...command(active, "m610f-retire") });
      expect(retired).toMatchObject({ progress: "reauthorization_required", selection: null, verifiedAt: null });
      for (let step = 0; step < 4 && retired.retirement === "due"; step++) {
        retired = await setup({ operation: "recover-retirement", ...command(retired, "m610f-cleanup-" + step) });
      }
      expect(retired.retirement).toBe("scheduled");
    } finally {
      const closed = once(server, "close");
      server.close();
      await closed;
      await service.drain();
      await t.f.close();
    }
  }, 45_000
);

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
  overrides: Partial<AtlassianOnboardingConfiguration> = {}, registry = t.f.runtime,
  confluenceKind: "page" | "page-tree" | "spaces" = "page-tree") {
  await t.independent();
  const { api, service } = await t.attach(t.f.runtime, registry, { operationalFixtures: true, ...overrides });
  const created = await api.create({ operationId: "create", profile });
  const started = await api.begin(command(created, "consent"));
  const callback = await service.stageCallback(t.f.actor.organisationId, t.callback(started.authorizationUrl));
  const admitted = await api.continueCallback(callback);
  const bound = await selectSite(api, admitted);
  const selection = atlassianProductForProfile(profile) === "jira" ? { product: "jira", projectIds: [project.id] } :
    { product: "confluence", selection: confluenceKind === "spaces" ? { kind: "spaces",spaceIds: [space.id] } :
      { kind: confluenceKind,spaceId: space.id,pageId: page.id } };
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
    expect(after?.applied.slice(-2)).toMatchObject([
      { version: 13, id: "013-atlassian-operational-authority" },
      { version: 14, id: "014-durable-task-delivery" }
    ]);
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

it("M6.10c-001 requires fresh consent after an interrupted intent without a storage receipt", async () => {
  const t = await fixture(), child = await openChild(t.f.database), concurrent = await openChild(t.f.database);
  try {
    const { api, service, operations, verified } = await operationalEnrollment(t);
    const pin = await operations.activate(command(verified, "activate"));
    const original = t.f.runtime.transaction.bind(t.f.runtime);
    vi.spyOn(t.f.runtime, "transaction").mockImplementation(async (name, ...args) => {
      const result = await original(name, ...args);
      if (name === "atlassian-refresh-intent") throw new Error("synthetic-interruption-after-intent");
      return result;
    });
    const exchanges = setRefresh(t);
    await expect(operations.verify(action(pin))).rejects.toMatchObject({ code: "authority-denied" });
    const attempts = t.f.db.collection("atlassian_refresh_attempts");
    const before = await attempts.findOne({ generation: pin.grantGeneration });
    expect(before).toMatchObject({ fence: 1, outcome: { phase: "admitting" } });
    const receipts = t.f.db.collection("connector_credential_operations");
    expect(await receipts.findOne({ operationId: before?.attemptId })).toBeNull();

    t.advance(15_000);
    const first = (await t.attach(child, child, { operationalFixtures: true })).api.operational!;
    const second = (await t.attach(concurrent, concurrent, { operationalFixtures: true })).api.operational!;
    const outcomes = await Promise.allSettled([first.verify(action(pin)), second.verify(action(pin))]);
    expect(outcomes).toContainEqual({ status: "rejected", reason: expect.objectContaining({ code: "reauthorization-required" }) });
    for (const result of outcomes) {
      if (result.status !== "rejected") throw new Error("Recovery returned operational access");
      expect(["reauthorization-required", "unknown-refresh-exchange"]).toContain(result.reason.code);
    }
    const classified = await attempts.findOne({ id: before?.id });
    expect(classified).toMatchObject({ attemptId: before?.attemptId, fence: 2,
      outcome: { phase: "reauthorization-required", reason: "successor-not-admitted", intent: before?.outcome.intent } });
    t.advance(15_000);
    await expect(first.verify(action(pin))).rejects.toMatchObject({ code: "reauthorization-required" });
    expect(await attempts.findOne({ id: before?.id })).toEqual(classified);
    expect(await receipts.findOne({ operationId: before?.attemptId })).toBeNull();
    expect(exchanges).toHaveBeenCalledTimes(1);
    noDisclosure(classified);

    let retired = await api.retire(command(await api.status({ id: pin.id }), "retire-unrecoverable"));
    for (let step = 0; step < 3 && retired.retirement === "due"; step++) {
      retired = await api.recoverRetirement(command(retired, "retire-unrecoverable-" + step));
    }
    expect(retired).toMatchObject({ progress: "reauthorization_required", retirement: "scheduled" });
    t.send.mockImplementation(async (url, init) => response(url, init));
    const consent = await api.begin(command(retired, "fresh-consent"));
    const callback = await service.stageCallback(t.f.actor.organisationId, t.callback(consent.authorizationUrl));
    const next = await selectSite(api, await api.continueCallback(callback), cloudId, "fresh-site");
    const selected = await api.selectResources({ ...command(next, "fresh-projects"), selection: { product: "jira", projectIds: [project.id] } });
    const fresh = await first.activate(command(await api.verify(command(selected, "fresh-verification")), "fresh-activation"));
    expect(fresh.grantGeneration).not.toBe(pin.grantGeneration);
    expect(fresh.credentialVersion).not.toBe(pin.credentialVersion);
    await expect(second.verify(action(pin))).rejects.toMatchObject({ code: "authority-denied" });
    const generations = t.f.db.collection("atlassian_grant_reservations");
    expect(await generations.findOne({ id: pin.grantGeneration })).toMatchObject({ kind: "closed" });
    expect(await generations.findOne({ id: fresh.grantGeneration })).toMatchObject({ kind: "held" });
    expect(await generations.countDocuments({ kind: "owner" })).toBe(1);
    expect(await t.f.db.collection("connector_credentials").countDocuments({ revokedAt: null })).toBe(1);
  } finally { vi.restoreAllMocks(); await concurrent.close(); await child.close(); await t.f.close(); }
}, 30_000);

it("M6.10c-001 retains an admitted receipt when a worker stops before entering the store", async () => {
  const t = await fixture(), child = await openChild(t.f.database);
  try {
    const { operations, verified } = await operationalEnrollment(t);
    const pin = await operations.activate(command(verified, "activate"));
    const original = t.f.runtime.transaction.bind(t.f.runtime);
    vi.spyOn(t.f.runtime, "transaction").mockImplementation(async (name, ...args) => {
      const result = await original(name, ...args);
      if (name === "atlassian-pending-credential-manage") throw new Error("synthetic-interruption-after-admission");
      return result;
    });
    const exchanges = setRefresh(t);
    await expect(operations.verify(action(pin))).rejects.toMatchObject({ code: "authority-denied" });
    const attempts = t.f.db.collection("atlassian_refresh_attempts");
    const before = await attempts.findOne({ generation: pin.grantGeneration });
    expect(before).toMatchObject({ fence: 1, outcome: { phase: "admitting" } });
    const receipts = t.f.db.collection("connector_credential_operations");
    expect(await receipts.findOne({ operationId: before?.attemptId })).toMatchObject({ state: "admitted", ref: before?.outcome.intent.ref });

    t.advance(15_000);
    const reopened = (await t.attach(child, child, { operationalFixtures: true })).api.operational!;
    await expect(reopened.verify(action(pin))).rejects.toMatchObject({ code: "refresh-storage-pending" });
    const uncertain = await attempts.findOne({ id: before?.id });
    expect(uncertain).toMatchObject({ fence: 2, outcome: { phase: "storage-uncertain", intent: before?.outcome.intent } });
    await expect(reopened.verify(action(pin))).rejects.toMatchObject({ code: "refresh-storage-pending" });
    expect(await attempts.findOne({ id: before?.id })).toEqual(uncertain);
    expect(await receipts.findOne({ operationId: before?.attemptId })).toMatchObject({ state: "unknown", attempts: 1 });
    expect(await t.f.db.collection("atlassian_grant_reservations").findOne({ id: pin.grantGeneration })).toMatchObject({ kind: "held" });
    expect(exchanges).toHaveBeenCalledTimes(1);
  } finally { vi.restoreAllMocks(); await child.close(); await t.f.close(); }
}, 30_000);

it("M6.10c-001 refuses to publish an exact provider version that fails its keyed proof", async () => {
  const t = await fixture(), child = await openChild(t.f.database);
  const compose = provider.composeStorage;
  let candidate: ReturnType<typeof reference.parse> | undefined;
  try {
    vi.spyOn(provider, "composeStorage").mockImplementation(async (...args) => {
      const ports = await compose(...args);
      return { ...ports, writer: async () => {
        const writer = await ports.writer();
        return { ...writer, async store(ref, material, initial, signal) {
          await writer.store(ref, material, initial, signal);
          if (!initial) candidate = ref;
        } };
      }, reader: async () => {
        const reader = await ports.reader();
        return { ...reader, async readExact(ref, authentication, signal) {
          const material = await reader.readExact(ref, authentication, signal);
          return ref.versionId === candidate?.versionId && material.authentication === "atlassian-delegated-oauth"
            ? { ...material, refreshToken: "synthetic-mismatched-successor" } : material;
        } };
      } };
    });
    const { operations, verified } = await operationalEnrollment(t);
    const pin = await operations.activate(command(verified, "activate"));
    const exchanges = setRefresh(t);
    await expect(operations.verify(action(pin))).rejects.toMatchObject({ code: "reauthorization-required" });
    expect(await t.f.db.collection("atlassian_refresh_attempts").findOne({ generation: pin.grantGeneration })).toMatchObject({
      outcome: { phase: "reauthorization-required", reason: "successor-proof-mismatch", intent: { ref: candidate } }
    });
    const reopened = (await t.attach(child, child, { operationalFixtures: true })).api.operational!;
    expect(await reopened.binding({ id: pin.id })).toEqual(pin);
    t.advance(15_000);
    await expect(reopened.verify(action(pin))).rejects.toMatchObject({ code: "reauthorization-required" });
    expect(exchanges).toHaveBeenCalledTimes(1);
  } finally { vi.restoreAllMocks(); await child.close(); await t.f.close(); }
}, 30_000);

it.each(["recover", "withdraw"] as const)("M6.10c-001 and M6.10c-002 %s after a late exact provider write", async disposition => {
  const t = await fixture(), child = await openChild(t.f.database), restarted = await openChild(t.f.database);
  const entered = deferred<void>(), release = deferred<void>();
  const store = provider.composeStorage;
  const inspected = vi.fn(), scheduled = vi.fn();
  let heldOnce = false;
  let pending: Promise<unknown> | undefined;
  try {
    vi.spyOn(provider, "composeStorage").mockImplementation(async (...args) => {
      const ports = await store(...args);
      return { ...ports, inspector: () => {
        const inspector = ports.inspector();
        return { ...inspector, inspect: ref => { inspected(ref); return inspector.inspect(ref); } };
      }, retirement: () => {
        const retirement = ports.retirement();
        return { ...retirement, scheduleDeletion: ref => { scheduled(ref); return retirement.scheduleDeletion(ref); } };
      }, writer: async () => {
        const writer = await ports.writer();
        return { ...writer, async store(ref, material, initial, signal) {
          if (initial || heldOnce) return writer.store(ref, material, initial, signal);
          heldOnce = true;
          entered.resolve();
          await release.promise;
          // Model an already dispatched provider request that completes after local withdrawal.
          await writer.store(ref, material, initial);
        } };
      } };
    });
    const { operations, verified } = await operationalEnrollment(t);
    const pin = await operations.activate(command(verified, "activate")), previous = await stored(t);
    let exchangeNumber = 0;
    const exchanges = setRefresh(t, () => refreshResponse(++exchangeNumber === 1 ? rotated : rotated + "-again"));
    pending = operations.verify(action(pin)).then(value => ({ value }), error => ({ error }));
    await Promise.race([entered.promise, pending.then(() => { throw new Error("Refresh ended before the provider barrier"); })]);
    t.advance(15_000);
    const first = (await t.attach(child, child, { operationalFixtures: true })).api;
    if (disposition === "recover") {
      await expect(first.operational!.verify(action(pin))).rejects.toMatchObject({ code: "refresh-storage-pending" });
    }
    const journal = t.f.db.collection("atlassian_refresh_attempts");
    const row = await journal.findOne({ generation: pin.grantGeneration });
    expect(row).toMatchObject(disposition === "recover" ? { fence: 2, outcome: { phase: "storage-uncertain" } }
      : { fence: 1, outcome: { phase: "admitting" } });
    const ref = reference.parse(row?.outcome.intent.ref);
    expect(exchanges).toHaveBeenCalledTimes(1);
    expect(await first.operational!.binding({ id: pin.id })).toEqual(pin);
    const replacement = (await t.attach(restarted, restarted, { operationalFixtures: true })).api;
    if (disposition === "recover") {
      release.resolve();
      expect(await pending).toMatchObject({ error: { code: "authority-denied" } });
      t.advance(15_000);
      await expect(replacement.operational!.verify(action(pin))).resolves.toMatchObject({ target: verifyTarget });
      expect(exchanges).toHaveBeenCalledTimes(2);
      expect(await journal.findOne({ id: row?.id })).toMatchObject({ fence: 3, outcome: { phase: "committed", intent: row?.outcome.intent } });
      const exchangedTokens = t.send.mock.calls.filter(([url]) => url.origin === "https://auth.atlassian.com").slice(-2)
        .map(([, request]) => JSON.parse(String(request.body)).refresh_token);
      expect(exchangedTokens).toEqual([refresh, rotated]);
      return;
    }

    inspected.mockClear();
    scheduled.mockClear();
    let status = await first.retire(command(await first.status({ id: pin.id }), "withdraw-with-write-in-flight"));
    expect(status).toMatchObject({ progress: "reauthorization_required", retirement: "due" });
    const credentials = t.f.db.collection("connector_credentials");
    const identity = { credentialId: pin.credentialId };
    const visit = (await credentials.findOne(identity))?.atlassianRetirement;
    expect(visit).toMatchObject({ cursor: expect.any(String) });
    await t.f.db.collection("iam_organisations").updateOne({}, {
      $set: { "connectorPolicy.allowIndependentConnectors": false }, $inc: { revision: 1 }
    });
    const beforeRestartWork = inspected.mock.calls.length + scheduled.mock.calls.length;
    status = await replacement.recoverRetirement(command(status, "resume-after-policy-withdrawal"));
    expect(inspected.mock.calls.length + scheduled.mock.calls.length - beforeRestartWork).toBeLessThanOrEqual(1);
    expect((await credentials.findOne(identity))?.atlassianRetirement).not.toEqual(visit);
    expect(status.retirement).toBe("due");
    expect(inspected).toHaveBeenCalledWith(ref);
    if (testProvider === "mongodb") expect(scheduled).toHaveBeenCalledWith(previous);
    else expect(scheduled).not.toHaveBeenCalled();
    expect(await credentials.findOne(identity)).toMatchObject({ cleanup: "due", activeVersion: null });
    const grants = t.f.db.collection("atlassian_grant_reservations");
    expect(await grants.findOne({ id: pin.grantGeneration })).toMatchObject({ kind: "held" });
    await expect(replacement.operational!.verify(action(pin))).rejects.toMatchObject({ code: "authority-denied" });

    release.resolve();
    expect(await pending).toMatchObject({ error: { code: "authority-denied" } });
    for (let step = 0; step < 7 && status.retirement === "due"; step++) {
      const previousWork = inspected.mock.calls.length + scheduled.mock.calls.length;
      status = await replacement.recoverRetirement(command(status, "retire-late-version-" + step));
      expect(inspected.mock.calls.length + scheduled.mock.calls.length - previousWork).toBeLessThanOrEqual(1);
    }
    expect(status.retirement).toBe("scheduled");
    expect(await credentials.findOne(identity)).toMatchObject({ cleanup: "scheduled", activeVersion: null });
    expect(await journal.findOne({ id: row?.id })).toEqual(row);
    const op = await t.f.db.collection("connector_credential_operations").findOne({ ...identity, operationId: row?.attemptId });
    expect(op).toMatchObject({ ref, state: "orphan" });
    expect(await grants.findOne({ id: pin.grantGeneration })).toMatchObject({ kind: "closed" });
    if (testProvider === "mongodb") {
      expect(op).toMatchObject({ atlassianRetiredAt: expect.any(Number) });
      expect(scheduled.mock.calls).toEqual([[previous], [ref]]);
    } else expect(scheduled.mock.calls).toEqual([[previous]]);
    expect(exchanges).toHaveBeenCalledTimes(1);
  } finally { release.resolve(); await pending; vi.restoreAllMocks(); await restarted.close(); await child.close(); await t.f.close(); }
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

const jiraReadIssue = { id: "10050", key: "RENAMED-7", fields: {
  project: { id: project.id, key: project.key }, summary: "Observe checkout",
  status: { id: "1", name: "Open" }, issuetype: { id: "2", name: "Task" }, priority: null,
  assignee: { displayName: "Fixture user", emailAddress: "private@example.test" }, labels: ["checkout"],
  created: "2026-01-01T00:00:00.000+0000", updated: "2026-01-01T00:00:00.000+0000",
  description: { type: "doc", version: 1, content: [
    { type: "paragraph", content: [{ type: "text", text: "Untrusted issue text" }] }
  ] },
  customfield_10001: "secret fixture custom field"
} };
const jiraExecutionAuthority: ExecutionAuthority = {
  async check(tx, actor, record) {
    const { workspaceId } = actor;
    const mode = await new IamState(tx, actor.organisationId).one("workspace_modes", { workspaceId, mode: "independent", status: "active" });
    if (!mode || record.trigger || !record.compositionSnapshot.tools[0]?.connectorId) throw Error("Fixture execution unavailable");
    const [tool] = record.compositionSnapshot.tools;
    const { pin } = await fenceCurrentPermission(tx, actor, "agent:execute",
      async () => ({ scope: { resource: { type: "agent", id: record.agentProfileId, workspaceId } }, value: null }), clock, [
        { action: "tool:execute", scope: { resource: { type: "tool", id: tool!.tool.id, workspaceId } } },
        { action: "connector:read", scope: { resource: { type: "connector", id: tool!.connectorId!, workspaceId } } }
      ]);
    return { role: pin.role, revision: pin.revision, validUntil: pin.validUntil };
  }
};

async function jiraExecutionProposal(t: TestFixture, pin: AtlassianOperationalBinding, definition: ToolDefinition, args: ModelJsonObject,
  resource: { id: string; members?: { id: string }[] }, projects: string[], sequence: number, leaseMs: number) {
  const { actor, runtime } = t.f, clock = t.testClock;
  const { organisationId, workspaceId, principalId } = actor;
  const tool = { id: definition.id, version: definition.version };
  const base = executionFixture(), timestamp = clock.now().toISOString(), executionId = "jira-read-" + sequence;
  let ordinal = 0;
  const ids = { next: (prefix: string) => prefix + "-" + sequence + "-" + ++ordinal };
  const limits = { ...base.effectiveLimits, maxDurationMs: 30_000 };
  const snapshot = { ...base.compositionSnapshot, organisationId, workspaceId, executionLimits: limits,
    tools: [{ tool, connectorId: pin.id }], connectorBindings: [{ connectorId: pin.id, mode: "independent" as const,
      resourceIds: projects, requiredCapabilities: [...definition.connectorRequirement!.capabilities] }] };
  const execution = { ...base, id: executionId, organisationId, workspaceId, principalId, compositionSnapshot: snapshot,
    effectiveLimits: limits, budget: executionBudgetSnapshot(limits, [], 0),
    createdAt: timestamp, updatedAt: timestamp, queuedAt: timestamp };
  await runtime.transaction("jira-execution-fixture", async tx => {
    const state = new IamState(tx, organisationId);
    const prior = await state.one("exec_definitions", { workspaceId, kind: "tool", "value.id": tool.id, "value.version": tool.version });
    if (!prior) await state.insert("exec_definitions", { organisationId, workspaceId, schemaVersion: 1, kind: "tool", value: definition });
  });
  const store = new MongoExecutionStore(runtime, actor, 1, jiraExecutionAuthority, clock, ids);
  expect(await store.create(execution)).toBe("created");
  const leased = await store.acquireLease(executionId, "jira-fixture", leaseMs);
  if (leased.status !== "acquired") throw Error("Fixture lease missing");
  const lease = leased.lease;
  expect((await store.transition(lease, 1, "running", null)).status).toBe("updated");
  const occurrence = { namespace: "", nodeId: "tools", occurrence: "turn-1", ordinal: 0 };
  const graph = snapshot.graph, checkpointId = "jira-proposal";
  const checkpoint = new MongoGraphState(store, lease);
  expect(await checkpoint.persistCheckpoint(ExecutionCheckpointInputDto.parse({
    id: checkpointId, parentId: null, namespace: "", graph, formatVersion: 1, pendingWrites: [],
    state: { format: 1, checkpoint: { v: 4, id: checkpointId, ts: timestamp, channel_versions: {}, versions_seen: {},
      channel_values: { data: { format: 1, graph, executionId, steps: 2, turn: 1, messages: [], edge: null, finished: false,
        outcome: { kind: "tool-calls", calls: [{ id: "proposal", modelCallId: "turn-1", tool, arguments: args }] } } }
    }, metadata: { source: "loop", step: 2, parents: {} }, newVersions: {} }
  }))).toBe("persisted");
  const invocationId = await sha256(JSON.stringify(["agentcontext-invocation-v1", organisationId, workspaceId,
    executionId, 1, graph.id, graph.version, "", "tools", "turn-1", 0]));
  const argumentsHash = await sha256(canonicalJson(args));
  const idempotencyKey = await toolOperationKey(invocationId, tool, pin.id, resource, argumentsHash);
  const intent = { tool, connectorId: pin.id, resource, invocationId, idempotencyKey, argumentsHash,
    argumentHashAlgorithm: "sha256-json-v1" as const, checkpointId, occurrence, effect: definition.sideEffect, maxAttempts: definition.maxAttempts };
  return { store, lease, ids, execution, intent };
}

async function admitJiraRead(t: TestFixture, pin: AtlassianOperationalBinding, operation: JiraReadId, args: ModelJsonObject,
  projects = [project.id], sequence = 1, leaseMs = 30_000) {
  const clock = t.testClock;
  const transportOnly = async (): Promise<never> => { throw Error("fixture tests do not dispatch through this registry"); };
  const { definition } = jiraReadRegistrations({ createdBy: t.f.actor.principalId, createdAt: clock.now().toISOString() },
    { binding: transportOnly, readJira: transportOnly, retrieveJira: transportOnly }, clock).find(row => row.definition.id === operation)!;
  const resource = "projectId" in args ? { id: String(args.projectId) } : { id: projects[0]!, members: projects.map(id => ({ id })) };
  const { store, lease, ids, execution, intent: proposed } = await jiraExecutionProposal(t, pin, definition, args, resource, projects, sequence, leaseMs);
  const ledger = new MongoExecutionTools(store, lease, async () => ({
    approvalRequired: false, validUntil: clock.now().getTime() + 30_000
  }));
  const intent = await ledger.ensureIntent(proposed);
  if (intent.status !== "created") throw Error("Fixture invocation missing");
  const attempt = await ledger.claim(proposed.invocationId, intent.record.revision);
  if (attempt.status !== "admitted") throw Error("Fixture attempt missing");
  return { ledger, ids, store, execution, request: { ...pin, operation, args, projects, receipt: attempt.receipt,
    deadline: clock.now().getTime() + 30_000, requestBudget: 60 } };
}

type FixtureRead = Awaited<ReturnType<typeof admitJiraRead>>;
async function fixtureReadGateway(t: TestFixture, attempt: Omit<FixtureRead,"request"> & {
  request: Pick<FixtureRead["request"],"id" | "deadline" | "receipt"> & { resources?: string[]; projects?: string[] };
}, workload: NonNullable<Api["operational"]>, provider: "jira" | "confluence" = "jira") {
  const { organisationId, workspaceId, principalId } = t.f.actor;
  const { binding } = workload;
  const pin = await binding({ id: attempt.request.id });
  const snapshot = await t.f.runtime.transaction("jira-gateway-fixture", async tx => {
    const state = new IamState(tx, organisationId);
    return { organisation: await state.organisation(), workspace: await state.workspace(workspaceId),
      member: await state.one("iam_memberships", { workspaceId, userId: principalId }) };
  });
  if (!snapshot.organisation || !snapshot.workspace || !snapshot.member) throw Error("Jira gateway fixture authority missing");
  const { organisation, workspace, member } = snapshot;
  const signal = new AbortController().signal;
  const refuse = (): never => { throw Error("Unsupported Jira fixture operation"); };
  const audit = new AuditService(new MongoAuditEvents(t.f.runtime), clock, attempt.ids);
  const proof = { revision: 1, validUntil: attempt.request.deadline, evaluatedAt: clock.now().getTime(),
    decision: { allowed: true, reasonCode: "jira-fixture", policyVersion: "1" } };
  const iam: AuthorisationService = {
    evaluate: async () => proof.decision, evaluateWithValidity: async () => proof, require: async () => 1,
    requireForWrite: async () => proof, evaluateResources: refuse, requireResourceScope: refuse
  };
  const ownership = { type: "workspace" as const, organisationId, workspaceId };
  const organisations = { findById: async () => organisation };
  const workspaces = { findById: async () => workspace, listByOrganisation: async () => [workspace] };
  const resources = (attempt.request.resources ?? attempt.request.projects ?? []).map(providerResourceId =>
    ({ connectorId: pin.id, providerResourceId, capabilities: ["read"] }));
  const governance = new ConnectorGovernance({
    directory: { async credential() {
      return { active: true, connectorId: pin.id, ownership, ownerId: principalId, provider,
        authentication: "atlassian-delegated-oauth", version: 1, issuedAt: clock.now().getTime(), expiresAt: proof.validUntil,
        targets: resources.map(row => ({ providerResourceId: row.providerResourceId, capability: "read", region: null })) };
    }, grants: () => [], revision: () => 1, stamp: () => 1, revoked: () => false, commit: refuse },
    iam, organisations, workspaces, clock, current: () => true, generationCurrent: () => true, ids: attempt.ids, audit,
    profiles: { findProfile: refuse, findProfileVersion: refuse, profileRevision: refuse, selection: refuse }
  });
  const register = provider === "jira" ? jiraReadRegistrations : confluenceReadRegistrations;
  const registrations = register({ createdBy: principalId, createdAt: clock.now().toISOString() }, workload, clock);
  const gateway = new ProtectedToolGateway({
    governance, audit, organisations, workspaces, iam, clock, scheduler: { schedule: () => () => {} },
    catalog: { readTool: tool => registrations.find(registered => registered.definition.id === tool.id &&
      registered.definition.version === tool.version)?.definition ?? null, toolAccessRevision: () => 1 },
    policies: { prepare: context => time => evaluateToolPolicies(context, [], 0, time) },
    permitsWriteObservation: () => false, approvals: refuse, approvalPreview: refuse, execution: refuse,
    memberships: { findByWorkspaceAndUser: async () => member, listByWorkspace: async () => [member] },
    connectors: { findConnector: async () => ({ id: pin.id, provider, status: "active", ownership }),
      listConnectorResources: async () => resources, listSharedResources: async () => [], syntheticConnection: () => false, revision: () => 1 },
    results: { claim: refuse, put: refuse, get: refuse, depend: refuse, current: refuse },
    proofCurrent: (value, time) => value.validUntil !== null && time < value.validUntil,
    registry: new ToolRegistry(registrations.map(row => row.entry), registrations.map(row => row.adapter), {
      resolve: ref => registrations.flatMap(row => row.schemas)
        .find(entry => entry.reference.id === ref.id && entry.reference.version === ref.version)?.schema ?? null
    }),
    codecs: { definition: ToolDefinitionDto, args: ToolArgumentsDto, bounded: CheckpointJsonDto }
  }).forDurableReadExecution(attempt.execution);
  const context = { access: await scopedAccess(attempt.store, attempt.request.receipt.fence, signal),
    effects: (provider === "jira" ? jiraReadEffects : confluenceReadEffects)(attempt.ledger, workload, clock, signal),
    retainLate: async () => {}, signal };
  return { gateway, context };
}

it("publishes a projected Jira issue through the Tool Gateway on both custody configurations", async () => {
  const t = await fixture(), registry = await testDatabase();
  try {
    const { operations, verified } = await operationalEnrollment(t, "jira", { jiraExecutionAuthority }, registry.runtime);
    const pin = await operations.activate(command(verified, "activate"));
    const admitted = await admitJiraRead(t, pin, "jira.issue.get", { projectId: project.id, issue: jiraReadIssue.key });
    const { request, ledger } = admitted;
    const exchanges = setRefresh(t);
    const fallback = t.send.getMockImplementation()!;
    t.send.mockImplementation(async (url, init) => {
      if (!url.pathname.includes("/rest/api/3/issue/")) return fallback(url, init);
      expect(url.origin).toBe("https://api.atlassian.com");
      expect(init).toMatchObject({ method: "GET", redirect: "error" });
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + rotatedAccess);
      expect(url.pathname).toMatch(/^\/ex\/jira\/cloud-one\/rest\/api\/3\/issue\/(RENAMED-7|10050)$/u);
      expect(url.searchParams.has("expand")).toBe(false);
      return Response.json(jiraReadIssue);
    });
    const { gateway, context } = await fixtureReadGateway(t, admitted, operations);
    const invocation = (await ledger.find(request.receipt.invocationId))!;
    const resource = await gateway.selectResource(context, invocation.tool, request.args);
    const result = await gateway.dispatch(context, { tool: invocation.tool, resource,
      arguments: request.args, receipt: request.receipt, idempotencyKey: invocation.idempotencyKey });
    expect(result).toEqual({ effect: "completed", resultRef: "tool:" + request.receipt.attemptId });
    expect(exchanges).toHaveBeenCalledTimes(1);
    const settled = await ledger.find(request.receipt.invocationId);
    expect(settled).toMatchObject({ status: "succeeded", attempts: [{ evidence: { effect: "completed" } }] });
    const persisted = await ledger.retrieve(request.receipt.invocationId, "tool:" + request.receipt.attemptId);
    const stored = atlassianJiraEvidence.parse(persisted?.value);
    expect(jiraReadCatalogue["jira.issue.get"].result.parse(stored.result)).toMatchObject({
      trust: "untrusted-external", issue: { id: jiraReadIssue.id, project: { id: project.id, key: project.key },
        assignee: "Fixture user", description: "Untrusted issue text" }
    });
    expect(JSON.stringify(persisted)).not.toMatch(/synthetic-(access|successor|central)|private@example.test|customfield/u);
    const current = await operations.binding({ id: pin.id });
    expect(current.credentialVersion).not.toBe(pin.credentialVersion);
    const replay = await gateway.retrieve(context, request.receipt.invocationId, "tool:" + request.receipt.attemptId);
    expect(replay).toEqual(stored.result);
    const readable = t.send.getMockImplementation()!;
    t.send.mockImplementation(async (url, init) => url.pathname.includes("/rest/api/3/issue/")
      ? new Response(null, { status: 404 }) : readable(url, init));
    await expect(gateway.retrieve(context, request.receipt.invocationId, "tool:" + request.receipt.attemptId))
      .rejects.toMatchObject({ reason: "RESULT_ACCESS" });
    t.send.mockClear();
    await expect(operations.readJira({ ...request, ...current })).rejects.toMatchObject({ code: "authority-denied" });
    expect(t.send).not.toHaveBeenCalled();
  } finally { await t.f.close(); await registry.close(); }
}, 45_000);

it("denies out-of-scope Jira projects, forged operations and stale receipts before acquisition", async () => {
  const t = await fixture(), registry = await testDatabase();
  try {
    const { operations, verified } = await operationalEnrollment(t, "jira", { jiraExecutionAuthority }, registry.runtime);
    const pin = await operations.activate(command(verified, "activate"));
    const { request } = await admitJiraRead(t, pin, "jira.project.get", { projectId: project.id });
    t.send.mockClear();
    const denials = [
      { ...request, projects: ["12345"], args: { projectId: "12345" } },
      { ...request, operation: "jira-create-issue", args: { projectId: project.id, summary: "Unauthorized effect" } },
      { ...request, credentialVersion: "0".repeat(64) },
      { ...request, grantGeneration: "f".repeat(64) },
      { ...request, cloudId: secondCloud },
      { ...request, receipt: { ...request.receipt, fence: { ...request.receipt.fence, fencingToken: 42 } } }
    ];
    for (const invalid of denials) await expect(operations.readJira(invalid)).rejects.toBeDefined();
    expect(t.send).not.toHaveBeenCalled();
  } finally { await t.f.close(); await registry.close(); }
}, 45_000);

it("does not claim refresh or acquire credentials after the originating Jira lease is superseded", async () => {
  const t = await fixture(), registry = await testDatabase();
  const entered = deferred<void>(), release = deferred<void>();
  let pending: Promise<unknown> | undefined;
  try {
    const { operations, verified } = await operationalEnrollment(t, "jira", { jiraExecutionAuthority }, registry.runtime);
    const pin = await operations.activate(command(verified, "activate"));
    const { request, store, execution } = await admitJiraRead(t, pin, "jira.project.get", { projectId: project.id });
    const exchange = setRefresh(t);
    t.send.mockClear();
    const transaction = t.f.runtime.transaction.bind(t.f.runtime);
    vi.spyOn(t.f.runtime, "transaction").mockImplementation(async (...args) => {
      if (args[0] === "atlassian-refresh-claim") {
        entered.resolve();
        await release.promise;
      }
      return transaction(...args);
    });
    pending = operations.readJira(request).catch((error: unknown) => error);
    await Promise.race([entered.promise, pending.then(() => { throw Error("Jira action ended before refresh admission"); })]);
    expect(await store.releaseLease(request.receipt.fence)).toBe(true);
    expect(await store.acquireLease(execution.id, "successor", 30_000)).toMatchObject({ status: "acquired" });
    release.resolve();
    await expect(pending).resolves.toMatchObject({ code: "authority-denied" });
    expect(exchange).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
    expect(await registry.db.collection("atlassian_refresh_attempts").countDocuments({})).toBe(0);
    expect(await t.f.db.collection("exec_evidence").countDocuments({ invocationId: request.receipt.invocationId })).toBe(0);
  } finally {
    release.resolve();
    await pending;
    vi.restoreAllMocks();
    await t.f.close();
    await registry.close();
  }
}, 45_000);

it("M6.10c-001 fences a withdrawing Jira lease during recovery and fails closed on a current Jira read", async () => {
  const t = await fixture(), registry = await testDatabase(), child = await openChild(t.f.database);
  const entered = deferred<void>(), release = deferred<void>();
  let pending: Promise<unknown> | undefined;
  try {
    const { operations, verified } = await operationalEnrollment(t, "jira", { jiraExecutionAuthority }, registry.runtime);
    const pin = await operations.activate(command(verified, "activate"));
    const original = t.f.runtime.transaction.bind(t.f.runtime);
    vi.spyOn(t.f.runtime, "transaction").mockImplementation(async (name, ...args) => {
      const result = await original(name, ...args);
      if (name === "atlassian-refresh-intent") throw new Error("synthetic-interruption-after-intent");
      return result;
    });
    const exchange = setRefresh(t);
    await expect(operations.verify(action(pin))).rejects.toMatchObject({ code: "authority-denied" });
    t.advance(15_000);
    const replacement = (await t.attach(child, registry.runtime, { operationalFixtures: true, jiraExecutionAuthority })).api.operational!;
    const args = { projectId: project.id };
    const { request, store, execution } = await admitJiraRead(t, pin, "jira.project.get", args);
    const transaction = child.transaction.bind(child);
    const barrier = vi.spyOn(child, "transaction").mockImplementation(async (...params) => {
      if (params[0] === "atlassian-refresh-recovery-admission") {
        entered.resolve();
        await release.promise;
      }
      return transaction(...params);
    });
    pending = replacement.readJira(request).catch((error: unknown) => error);
    await Promise.race([entered.promise, pending.then(() => { throw Error("Jira read ended before recovery classification"); })]);
    expect(await store.releaseLease(request.receipt.fence)).toBe(true);
    expect(await store.acquireLease(execution.id, "successor", 30_000)).toMatchObject({ status: "acquired" });
    release.resolve();
    await expect(pending).resolves.toMatchObject({ code: "authority-denied" });
    barrier.mockRestore();
    const journal = registry.db.collection("atlassian_refresh_attempts");
    expect(await journal.findOne({ generation: pin.grantGeneration })).toMatchObject({ fence: 2, outcome: { phase: "admitting" } });

    t.advance(15_000);
    const current = await admitJiraRead(t, pin, "jira.project.get", args, [project.id], 2);
    await expect(replacement.readJira(current.request)).rejects.toMatchObject({ code: "reauthorization-required" });
    expect(await journal.findOne({ generation: pin.grantGeneration })).toMatchObject({ fence: 3, outcome: { phase: "reauthorization-required" } });
    expect(await t.f.db.collection("exec_evidence").countDocuments({ invocationId: { $in: [
      request.receipt.invocationId, current.request.receipt.invocationId
    ] } })).toBe(0);
    expect(exchange).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve();
    await pending;
    vi.restoreAllMocks();
    await child.close();
    await t.f.close();
    await registry.close();
  }
}, 45_000);

it.each([
  { change: "lease expiry", boundary: "atlassian-refresh-claim" },
  { change: "tool policy withdrawal", boundary: "atlassian-refresh-claim" },
  { change: "attempt invalidation", boundary: "atlassian-refresh-claim" },
  { change: "cached token lease withdrawal", boundary: "atlassian-action-check" },
  { change: "lease withdrawal before refresh dispatch", boundary: "atlassian-refresh-dispatch-fence" },
  { change: "lease withdrawal before rotation publication", boundary: "atlassian-refresh-publish" },
  { change: "historical result withdrawal", boundary: "atlassian-action-check" }
])("fences protected Jira work after $change", async ({ change, boundary }) => {
  const t = await fixture(), registry = await testDatabase();
  const entered = deferred<void>(), release = deferred<void>();
  let pending: Promise<unknown> | undefined;
  try {
    const reads = vi.fn();
    const compose = provider.composeStorage;
    const custodySpy = vi.spyOn(provider, "composeStorage").mockImplementation(async (...args) => {
      const ports = await compose(...args);
      return { ...ports, async reader() {
        const reader = await ports.reader();
        return {
          readExact: (...params: Parameters<typeof reader.readExact>) => {
            reads();
            return reader.readExact(...params);
          },
          close: () => reader.close()
        };
      } };
    });
    const { operations, verified } = await operationalEnrollment(t, "jira", { jiraExecutionAuthority }, registry.runtime);
    const pin = await operations.activate(command(verified, "activate"));
    const args = { projectId: project.id }, exchange = setRefresh(t);
    const respond = t.send.getMockImplementation()!;
    t.send.mockImplementation(async (url, init) => url.pathname.endsWith("/project/" + project.id)
      ? Response.json(project) : respond(url, init));
    const history = change === "historical result withdrawal", cached = change === "cached token lease withdrawal";
    const initial = await admitJiraRead(t, pin, "jira.project.get", args, [project.id], 1, change === "lease expiry" ? 1_000 : 30_000);
    let subject = initial;
    if (cached || history) {
      await expect(operations.readJira(initial.request)).resolves.toMatchObject({ result: { project } });
      const current = await operations.binding({ id: pin.id });
      subject = history ? { ...initial, request: { ...initial.request, ...current } }
        : await admitJiraRead(t, current, "jira.project.get", args, [project.id], 2);
    }
    const { request, ledger, store, execution } = subject;
    const receipt = request.receipt;
    const tenant = { organisationId: t.f.actor.organisationId, workspaceId: t.f.actor.workspaceId };
    const actorId = t.f.actor.principalId, timestamp = t.testClock.now().toISOString();
    const policy: ToolPermissionPolicy = { id: "jira-read-policy", ...tenant, name: "Jira read policy", revision: 1,
      subject: { kind: "members" }, tool: { id: request.operation, version: jiraReadVersion, kind: "exact" },
      agentProfileId: null, scope: { kind: "any" }, effect: "allow", status: "active", expiresAt: null,
      createdBy: actorId, updatedBy: actorId, createdAt: timestamp, updatedAt: timestamp };
    const policyWriter = new MongoExecutionPolicies(store);
    const event = { ...tenant, actorId, resourceType: "tool-policy", resourceId: policy.id, outcome: "success" as const,
      timestamp, metadata: {} };
    if (change === "tool policy withdrawal") {
      expect(await policyWriter.commit(execution.id, policy, 0, 0,
        { ...event, id: "jira-allow", requestId: "jira-allow", action: "tool-policy:create" })).toBe(true);
    }
    const transaction = t.f.runtime.transaction.bind(t.f.runtime);
    let held = false;
    const barrier = vi.spyOn(t.f.runtime, "transaction").mockImplementation(async (...params) => {
      if (!held && params[0] === boundary) {
        held = true;
        entered.resolve();
        await release.promise;
      }
      return transaction(...params);
    });
    reads.mockClear();
    exchange.mockClear();
    t.send.mockClear();
    pending = (history ? operations.retrieveJira(request) : operations.readJira(request)).catch((error: unknown) => error);
    await Promise.race([entered.promise, pending.then(() => { throw Error("Jira action ended before " + boundary); })]);
    const priorReads = reads.mock.calls.length, priorSends = t.send.mock.calls.length;
    if (change === "lease expiry") {
      t.advance(1_000);
    } else if (change === "tool policy withdrawal") {
      expect(await policyWriter.commit(execution.id, { ...policy, effect: "deny", revision: 2 }, 1, 1,
        { ...event, id: "jira-deny", requestId: "jira-deny", action: "tool-policy:update" })).toBe(true);
      expect(await t.f.db.collection("exec_policy_current").findOne({ "value.id": policy.id }))
        .toMatchObject({ epoch: 2, value: { revision: 2, effect: "deny" } });
    } else if (change === "attempt invalidation") {
      const record = await ledger.find(receipt.invocationId);
      expect(await ledger.settle(receipt, record!.revision, { effect: "unknown", code: "unobserved" })).toBeDefined();
      expect(await ledger.find(receipt.invocationId)).toMatchObject({ attempts: [{ evidence: { effect: "unknown" } }] });
    } else {
      expect(await store.releaseLease(receipt.fence)).toBe(true);
    }
    release.resolve();
    await expect(pending).resolves.toMatchObject({ code: expect.stringMatching(/^(authority-denied|cancelled)$/u) });
    expect(reads).toHaveBeenCalledTimes(priorReads);
    expect(t.send).toHaveBeenCalledTimes(priorSends);
    expect(await t.f.db.collection("exec_evidence").countDocuments({ invocationId: receipt.invocationId })).toBe(history ? 1 : 0);
    if (change === "lease withdrawal before rotation publication") {
      expect(exchange).toHaveBeenCalledTimes(1);
      expect(await registry.db.collection("atlassian_refresh_attempts").findOne({ "previous.versionId": pin.credentialVersion }))
        .toMatchObject({ outcome: { phase: "admitting", intent: { ref: { credentialId: pin.credentialId } } } });
      expect((await operations.binding({ id: pin.id })).credentialVersion).toBe(pin.credentialVersion);
    } else {
      expect(exchange).not.toHaveBeenCalled();
    }
    barrier.mockRestore();
    custodySpy.mockRestore();
  } finally {
    release.resolve();
    await pending;
    vi.restoreAllMocks();
    await t.f.close();
    await registry.close();
  }
}, 45_000);

it("rejects an issue that moves out of the selected Jira project after initial resolution", async () => {
  const t = await fixture(), registry = await testDatabase();
  try {
    const { operations, verified } = await operationalEnrollment(t, "jira", { jiraExecutionAuthority }, registry.runtime);
    const pin = await operations.activate(command(verified, "activate"));
    const { request, ledger } = await admitJiraRead(t, pin, "jira.issue.get", { projectId: project.id, issue: jiraReadIssue.key });
    setRefresh(t);
    const fallback = t.send.getMockImplementation()!;
    let reads = 0;
    t.send.mockImplementation(async (url, init) => {
      if (!url.pathname.includes("/rest/api/3/issue/")) return fallback(url, init);
      return Response.json(++reads < 3 ? jiraReadIssue : { ...jiraReadIssue,
        fields: { ...jiraReadIssue.fields, project: { id: "54321", key: "OTHER" } } });
    });
    await expect(operations.readJira(request)).rejects.toMatchObject({ code: "issue-inaccessible" });
    expect(reads).toBe(3);
    expect(await ledger.retrieve(request.receipt.invocationId, "tool:" + request.receipt.attemptId)).toBeNull();
  } finally { await t.f.close(); await registry.close(); }
}, 45_000);

it("lists only the selected Jira project when the upstream site also returns an unselected project", async () => {
  const t = await fixture(), registry = await testDatabase();
  try {
    const { operations, verified } = await operationalEnrollment(t, "jira", { jiraExecutionAuthority }, registry.runtime);
    const pin = await operations.activate(command(verified, "activate"));
    const { request } = await admitJiraRead(t, pin, "jira.projects.list", {});
    setRefresh(t);
    const fallback = t.send.getMockImplementation()!;
    t.send.mockImplementation(async (url, init) => url.pathname.endsWith("/project/search")
      ? Response.json({ startAt: 0, maxResults: 50, isLast: true, values: [project,
        { id: "9999", key: "PRIVATE", name: "Unselected project" }] })
      : fallback(url, init));
    t.send.mockClear();
    await expect(operations.readJira(request)).resolves.toMatchObject({ result: { projects: [project] } });
    expect(t.send.mock.calls.filter(([url]) => url.pathname.endsWith("/mypermissions"))
      .map(([url]) => url.searchParams.get("projectId"))).toEqual([project.id]);
  } finally { await t.f.close(); await registry.close(); }
}, 45_000);


const writeScopes = [...jira, "write:jira-work"];
const writeApplication = (database: string) => ({ ...application, grantRegistryDatabase: database,
  profiles: [...application.profiles, jiraTaskCreationOAuthProfile] });

async function jiraTaskOptIn(t: TestFixture, allowed: boolean, expectedRevision = 0) {
  const { actor } = t.f;
  await t.f.runtime.transaction("jira-task-fixture-policy", async tx => {
    const state = new IamState(tx, actor.organisationId);
    expect(await new IamPlatform(state).updateConnectorPolicy(actor.organisationId, true, true, {
      id: "jira-task-policy-" + expectedRevision, organisationId: actor.organisationId, workspaceId: null,
      actorId: actor.principalId, action: "organisation:connector-policy:update", resourceType: "organisation",
      resourceId: actor.organisationId, outcome: "success", timestamp: t.testClock.now().toISOString(), requestId: "jira-fixture",
      metadata: { allowIndependentJiraTaskCreation: allowed, connectorAccessRevision: expectedRevision + 1 }
    }, await state.revision(), { expectedRevision, allowIndependentJiraTaskCreation: allowed })).toBe("updated");
  });
}

const taskType = { id: "10001", name: "Task", subtask: false, hierarchyLevel: 0 };
const taskFields = Object.entries({ project: "project", issuetype: "issuetype", summary: "string", description: "string" })
  .map(([fieldId, type]) => ({ fieldId, schema: { type, system: fieldId }, required: fieldId !== "description",
    hasDefaultValue: false, operations: ["set"] }));
const taskCreated = () => Response.json({ id: "90001", key: project.key + "-123",
  self: "https://test.atlassian.net/rest/api/3/issue/90001", unapprovedEcho: access }, { status: 201 });

function jiraTaskSender(t: TestFixture, opts: { scope?: string; siteScopes?: string[]; create?: boolean;
    refreshSeconds?: number; beforeRefresh?: () => Promise<void>; beforePermissions?: () => Promise<void>;
    types?: readonly unknown[]; fields?: readonly unknown[]; incomplete?: boolean; createTask?: AtlassianSender } = {}) {
  t.send.mockImplementation(async (url, req) => {
    if (url.origin === "https://auth.atlassian.com") {
      expect(url.pathname).toBe("/oauth/token");
      const request = JSON.parse(String(req.body));
      const rotating = request.grant_type === "refresh_token";
      if (rotating) await opts.beforeRefresh?.();
      return Response.json({ access_token: access, token_type: "Bearer", expires_in: rotating ? opts.refreshSeconds ?? 3600 : 3600,
        refresh_token: rotating ? request.refresh_token + "-next" : refresh, scope: opts.scope ?? writeScopes.join(" ") });
    }
    if (url.pathname === "/oauth/token/accessible-resources") return Response.json([
      site(cloudId, opts.siteScopes ?? writeScopes), site(secondCloud, jira)
    ]);
    if (url.pathname.endsWith("/mypermissions") && url.searchParams.get("permissions")?.includes("CREATE_ISSUES")) {
      expect(req.method).toBe("GET");
      expect(url.searchParams.get("projectId")).toBe(project.id);
      await opts.beforePermissions?.();
      return Response.json({ permissions: { BROWSE_PROJECTS: { key: "BROWSE_PROJECTS", havePermission: true },
        CREATE_ISSUES: { key: "CREATE_ISSUES", havePermission: opts.create ?? true } } });
    }
    const prefix = "/ex/jira/" + cloudId + "/rest/api/3/issue";
    const metadata = prefix + "/createmeta/" + project.id + "/issuetypes";
    if (url.pathname === metadata || url.pathname.startsWith(metadata + "/")) {
      expect(req.method).toBe("GET");
      expect(new Headers(req.headers).get("authorization")).toBe("Bearer " + access);
      const issueTypes = opts.types ?? [taskType], fields = opts.fields ?? taskFields;
      const startAt = Number(url.searchParams.get("startAt"));
      return url.pathname === metadata
        ? Response.json({ issueTypes: startAt === 0 ? issueTypes : [], startAt, total: issueTypes.length, maxResults: 50 })
        : Response.json({ fields: startAt === 0 ? fields : [], startAt,
          total: opts.incomplete ? fields.length + 1 : fields.length, maxResults: 50 });
    }
    if (url.pathname === prefix && req.method === "POST" && opts.createTask) return opts.createTask(url, req);
    return response(url, req);
  });
}

it("requires revisioned opt-in and trusted explicit Jira write consent before enrollment", async () => {
  const t = await fixture();
  try {
    await t.independent();
    const profile = jiraTaskCreationOAuthProfile, input = { operationId: "write-create", profile };
    const { api: standard } = await t.attach();
    await expect(standard.create(input)).rejects.toMatchObject({ code: "not_found" });
    const settings = { operationalFixtures: true as const, currentApplication: () => writeApplication(t.f.database) };
    const { api, service } = await t.attach(t.f.runtime, t.f.runtime, settings);
    await expect(api.create(input)).rejects.toMatchObject({ code: "not_found" });
    await jiraTaskOptIn(t, true);
    const read = await api.create({ operationId: "read-create", profile: "jira" });
    await expect(api.begin(command(read, "promote"), profile)).rejects.toMatchObject({ code: "conflict" });
    const created = await api.create(input);
    const start = await api.begin(command(created, "write-consent"));
    expect(new URL(start.authorizationUrl!).searchParams.get("scope")?.split(" ")).toEqual([...writeScopes, "offline_access"]);
    jiraTaskSender(t, { scope: jira.join(" ") });
    const handle = await service.stageCallback(t.f.actor.organisationId, t.callback(start.authorizationUrl));
    await expect(api.continueCallback(handle)).resolves.toMatchObject({ progress: "authorization_denied" });
    expect(await t.f.db.collection("atlassian_grant_reservations").countDocuments()).toBe(0);
  } finally { await t.f.close(); }
}, 30_000);

it.each([
  ["selected site without write scope", { siteScopes: jira }, "site-inaccessible"],
  ["selected project without Create Issues", { create: false }, "permission-unconfirmed"]
] as const)("rejects a write enrollment with %s", async (_label, providerEvidence, errorCode) => {
  const t = await fixture();
  try {
    await jiraTaskOptIn(t, true);
    jiraTaskSender(t, { ...providerEvidence });
    await expect(operationalEnrollment(t, jiraTaskCreationOAuthProfile, {
      currentApplication: () => writeApplication(t.f.database)
    })).rejects.toMatchObject({ code: errorCode });
    expect(await t.f.db.collection("connector_credentials").countDocuments({ operationalAtlassian: true })).toBe(0);
  } finally { await t.f.close(); }
}, 30_000);

async function jiraTaskProposalFixture(t: TestFixture, options: { refreshSeconds?: number; family?: boolean; leaseMs?: number; creation?: true } = {}) {
  await jiraTaskOptIn(t, true);
  jiraTaskSender(t, options);
  const enrollment = await operationalEnrollment(t, jiraTaskCreationOAuthProfile, {
    currentApplication: () => writeApplication(t.f.database), jiraExecutionAuthority
  });
  const { service, operations } = enrollment;
  const initial = await operations.activate(command(enrollment.verified, "activate-write"));
  const draftTarget = { binding: initial, configurationId: application.id, profile: jiraTaskCreationOAuthProfile,
    organisationPolicyRevision: 1, projectId: project.id };
  const args = { projectKey: project.key, summary: "Review the issue", description: "Verify the selected project and proposed Task." };
  const { tool, inputSchema, outputSchema, effect, capability } = independentJiraTaskCreation;
  const definition: ToolDefinition = { ...tool, name: "Create Jira Task", description: "Review one proposed Jira Task.",
    inputSchema, outputSchema: options.creation ? outputSchema : { id: "jira-task-creation-fixture-output", version: 1 },
    createdAt: t.testClock.now().toISOString(), createdBy: t.f.actor.principalId, status: "active", capabilities: ["external-write"],
    connectorRequirement: { providerId: "jira", capabilities: [capability] }, sideEffect: effect, maxAttempts: 1, timeoutMs: 30_000 };
  let sequence = 80;
  const start = async (target: typeof draftTarget) => {
    const started = await jiraExecutionProposal(t, target.binding, definition, args,
      { id: jiraProjectId(project.key) }, [project.id], sequence++, options.leaseMs ?? 30_000);
    const proposal = IndependentJiraTaskProposalDto.parse({ target, args, intent: started.intent,
      fence: IndependentJiraTaskProposalDto.shape.fence.strip().parse(started.lease),
      deadline: t.testClock.now().getTime() + 25_000 });
    return { ...started, proposal };
  };
  const { store, execution, intent, proposal: draft } = await start(draftTarget);
  const timestamp = t.testClock.now().toISOString(), { organisationId, workspaceId, principalId } = t.f.actor;
  const policy: ToolPermissionPolicy = {
    id: "jira-fixture-allow", name: "Allow Jira proposal", organisationId, workspaceId, revision: 1,
    createdBy: principalId, updatedBy: principalId, createdAt: timestamp, updatedAt: timestamp,
    subject: { kind: "members" }, tool: options.family ? { kind: "family", id: tool.id } : { kind: "exact", ...tool }, agentProfileId: null,
    scope: { kind: "jira-project", connectorId: initial.id, projectKey: project.key, capability },
    effect: "allow", status: "active", expiresAt: null
  };
  const audit = { id: "jira-fixture-policy-created", organisationId, workspaceId, actorId: principalId,
    timestamp, action: "tool-policy:create", resourceType: "tool-policy", resourceId: policy.id,
    outcome: "success" as const, metadata: {}, requestId: "jira-fixture" };
  const policies = new MongoExecutionPolicies(store);
  expect(await policies.commit(execution.id, policy, 0, 0, audit)).toBe(true);
  const { target } = options.creation
    ? IndependentJiraTaskCreationPreparationDto.parse(await operations.prepareIndependentJiraTaskCreation(draft))
    : IndependentJiraTaskPreparationDto.parse(await operations.prepareIndependentJiraTask(draft));
  const proposal = { ...draft, target }, { binding } = target;
  expect(binding.credentialVersion).not.toEqual(initial.credentialVersion);
  expect(await t.f.db.collection("exec_invocations").countDocuments({ executionId: execution.id })).toBe(0);
  expect(await t.f.db.collection("exec_approvals").countDocuments({ executionId: execution.id })).toBe(0);
  const reviewerProof = { sessionToken: "r".repeat(43), csrfToken: "c".repeat(43) };
  const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
  await t.f.db.collection("iam_sessions").updateOne({ id: t.f.second.sessionId }, {
    $set: { secretHash: digest(reviewerProof.sessionToken), csrfSecretHash: digest(reviewerProof.csrfToken) }
  });
  const reviewer = (await service.authenticate(organisationId, workspaceId, reviewerProof)).operational!;
  const review = (pending: { id: string }, current: JiraProposal = proposal) => ({ target: current.target, executionId: current.fence.executionId,
    simulationGeneration: current.fence.simulationGeneration, approvalId: pending.id, deadline: current.deadline });
  const resolution = (pending: { revision: number }, decision: "approved" | "denied") =>
    ({ expectedRevision: pending.revision, decision, reason: "reviewed" });
  return { proposal, start, store, target, args, binding, operations, execution, intent, tool, policy, policies, audit, review, resolution,
    approve: (pending: { id: string; revision: number }, decision: "approved" | "denied", current: JiraProposal = proposal) =>
      reviewer.resolveIndependentJiraTaskApproval(review(pending, current), resolution(pending, decision)) };
}

async function admittedTask(t: TestFixture) {
  const setup = await jiraTaskProposalFixture(t, { creation: true });
  const { proposal, approve, operations } = setup;
  const target = IndependentJiraTaskCreationPreparationDto.shape.target.parse(proposal.target);
  const pending = await operations.requestIndependentJiraTaskApproval(proposal);
  expect(pending.binding.preview).toMatchObject({ creation: target.creation });
  await approve(pending, "approved");
  const receipt = await operations.admitIndependentJiraTask(proposal, pending.id);
  const request = IndependentJiraTaskMutationDto.parse({ target, args: proposal.args,
    receipt, approvalId: pending.id, deadline: proposal.deadline });
  return { ...setup, request };
}

async function foregroundTaskFixture(t: TestFixture) {
  const { binding, execution } = await jiraTaskProposalFixture(t, { creation: true });
  const { organisationId, workspaceId } = t.f.actor;
  const attach = () => t.attach(t.f.runtime, t.f.runtime, { operationalFixtures: true, jiraExecutionAuthority,
    currentApplication: () => writeApplication(t.f.database) });
  const { api, service } = await attach();
  const reviewer = await service.authenticate(organisationId, workspaceId, { sessionToken: "r".repeat(43), csrfToken: "c".repeat(43) });
  const setup = (await api.list({})).setups.find(row => row.id === binding.id)!;
  const preparation = { operation: "prepare-jira-task" as const, ...command(setup, "foreground-proposal"),
    request: { summary: "Foreground checkout task", description: "Review the exact checkout task." } };
  const prepare = (signal?: AbortSignal) => api.jiraTask!(preparation, signal);
  const record = (executionId: string) => t.f.db.collection("exec_records").findOne({ executionId, foreground: true });
  const approve = async (executionId: string) => {
    const pending = await api.jiraTask!({ operation: "request-jira-task-approval", executionId });
    return reviewer.jiraTask!({ operation: "resolve-jira-task-approval", executionId,
      resolution: { expectedRevision: pending.approval!.revision, decision: "approved", reason: "reviewed" } });
  };
  return { api, attach, setup, preparation, prepare, record, approve, queuedExecutionId: execution.id };
}

it.each(["before approval", "after approval", "after worker restart"] as const)(
  "M6.10f-R01 closes foreground expiry %s without a provider dispatch", async phase => {
    const t = await fixture();
    try {
      const { api, attach, prepare, preparation, record, approve, queuedExecutionId } = await foregroundTaskFixture(t);
      const sender = vi.fn<AtlassianSender>(async () => taskCreated());
      jiraTaskSender(t, { createTask: sender });
      const { executionId } = await prepare();
      const store = new MongoExecutionStore(t.f.runtime, t.f.actor, 1, jiraExecutionAuthority, t.testClock, { next: prefix => prefix + "-r01" });
      expect(await store.acquireLease(executionId, "ordinary", 1000)).toEqual({ status: "obsolete" });
      expect(await store.reconcileDelivery(executionId, 0, "ordinary-r01")).toBe("ineligible");
      expect((await store.recoveryPage()).items.map(item => item.executionId)).toEqual([queuedExecutionId]);
      const start = await t.f.db.collection("exec_starts").findOne({ executionId });
      const input = await store.content(executionId, "input");
      expect(input).not.toBeNull();
      expect(await store.findStart(start!.key, input)).toBe("input_conflict");
      expect(await store.findStart(start!.key, input, "foreground")).toMatchObject({ existing: { id: executionId } });
      expect(await t.f.db.collection("exec_outbox").countDocuments({ executionId })).toBe(0);
      if (phase === "after approval") await approve(executionId);
      const running = phase === "after worker restart" ? (await attach()).api : api;
      if (phase === "after worker restart") {
        await expect(running.jiraTask!({ operation: "dispatch-jira-task", executionId })).rejects.toThrow();
        expect(await record(executionId)).toMatchObject({ value: { status: "running" } });
      }
      t.advance(60_001);
      if (phase === "after approval") {
        await expect(running.jiraTask!({ operation: "inspect-jira-task", executionId })).resolves.toMatchObject({
          executionSettlement: "settled", mayDispatch: false, outcome: null
        });
      } else await expect(running.jiraTask!({ operation: "inspect-jira-task", executionId })).rejects.toThrow();
      expect(await record(executionId)).toMatchObject({ lease: null, value: { status: "cancelled" } });
      await expect(running.jiraTask!(preparation)).rejects.toThrow();
      await expect(running.jiraTask!({ operation: "dispatch-jira-task", executionId })).rejects.toThrow();
      expect(await t.f.db.collection("exec_attempts").countDocuments({ executionId })).toBe(0);
      expect(sender).toHaveBeenCalledTimes(0);
    } finally { await t.f.close(); }
  }, 55_000);

it("M6.10f-R01 closes interrupted foreground preparation after durable admission", async () => {
  const t = await fixture();
  try {
    const { prepare } = await foregroundTaskFixture(t);
    const controller = new AbortController();
    const sender = vi.fn<AtlassianSender>(async () => taskCreated());
    jiraTaskSender(t, { createTask: sender, beforePermissions: async () => {
      expect(await t.f.db.collection("exec_records").countDocuments({ foreground: true, "value.status": "running" })).toBe(1);
      controller.abort();
    } });
    await expect(prepare(controller.signal)).rejects.toThrow();
    expect(await t.f.db.collection("exec_records").findOne({ foreground: true })).toMatchObject({
      lease: null, value: { status: "cancelled" }
    });
    expect(sender).toHaveBeenCalledTimes(0);
  } finally { await t.f.close(); }
}, 55_000);

it.each([
  ["confirmed with conflicting staged result", "confirmed", "succeeded"],
  ["rejected with a revision conflict", "rejected", "failed"],
  ["ambiguous after issue", "operator-review-required", "failed"]
] as const)("M6.10f-R01 reconciles %s without replay after restart", async (_scenario, outcome, terminal) => {
  const t = await fixture();
  try {
    const { api, attach, prepare, record, approve } = await foregroundTaskFixture(t);
    const { executionId } = await prepare();
    await approve(executionId);
    const filter = { executionId, foreground: true };
    const original = t.f.runtime.transaction.bind(t.f.runtime);
    let originalRevision: number | undefined;
    const guard = vi.spyOn(t.f.runtime, "transaction").mockImplementation(async (name, ...args) => {
      const result = await original(name, ...args);
      if (name === "execution-jira-task-custody" && outcome !== "operator-review-required") {
        const row = (await record(executionId))!;
        originalRevision = row.value.revision;
        if (outcome === "confirmed") {
          await t.f.db.collection("exec_content").insertOne({ organisationId: row.organisationId, workspaceId: row.workspaceId,
            simulationGeneration: row.simulationGeneration, executionId, schemaVersion: 1, kind: "result", epoch: row.epoch,
            value: { status: "fixture-conflict" } });
        } else await t.f.db.collection("exec_records").updateOne(filter, { $set: { "value.revision": Number.MAX_SAFE_INTEGER } });
      }
      return result;
    });
    const sender = vi.fn<AtlassianSender>(async () => outcome === "confirmed" ? taskCreated() :
      outcome === "rejected" ? Response.json({ errors: { summary: "Rejected by Jira" } }, { status: 400 }) :
        new Response(null, { status: 503 }));
    jiraTaskSender(t, { createTask: sender });
    const dispatched = await api.jiraTask!({ operation: "dispatch-jira-task", executionId });
    expect(dispatched).toMatchObject({ outcome: { status: outcome }, mayDispatch: false,
      executionSettlement: outcome === "operator-review-required" ? "settled" : "recovery-required" });
    guard.mockRestore();
    if (outcome !== "operator-review-required") {
      expect(await record(executionId)).toMatchObject({ value: { status: "running" } });
      expect(originalRevision).toBeDefined();
      if (outcome === "confirmed") await t.f.db.collection("exec_content").deleteOne({ executionId, kind: "result", "value.status": "fixture-conflict" });
      else await t.f.db.collection("exec_records").updateOne(filter, { $set: { "value.revision": originalRevision } });
    }
    t.advance(60_001);
    const restarted = (await attach()).api;
    const read = { operation: "inspect-jira-task" as const, executionId };
    for (const observed of await Promise.all([restarted.jiraTask!(read), restarted.jiraTask!(read)])) {
      expect(observed).toMatchObject({ outcome: { status: outcome }, executionSettlement: "settled", mayDispatch: false });
    }
    const closed = await record(executionId);
    expect(closed).toMatchObject({ lease: null, value: { status: terminal } });
    await expect(restarted.jiraTask!({ operation: "dispatch-jira-task", executionId })).resolves.toMatchObject({ outcome: { status: outcome } });
    expect((await record(executionId))?.value.revision).toBe(closed?.value.revision);
    expect(await t.f.db.collection("exec_attempts").countDocuments({ executionId })).toBe(1);
    expect(await t.f.db.collection("exec_evidence").countDocuments({ executionId })).toBe(outcome === "confirmed" ? 1 : 0);
    expect(sender).toHaveBeenCalledTimes(1);
  } finally { vi.restoreAllMocks(); await t.f.close(); }
}, 75_000);

it("M6.10f-R01 denies foreground reconciliation and dispatch after connector retirement", async () => {
  const t = await fixture();
  try {
    const { api, setup, prepare, approve } = await foregroundTaskFixture(t);
    const { executionId } = await prepare();
    await approve(executionId);
    const sender = vi.fn<AtlassianSender>(async () => taskCreated());
    jiraTaskSender(t, { createTask: sender });
    const current = (await api.list({})).setups.find(row => row.id === setup.id)!;
    await api.retire(command(current, "r01-retire"));
    await expect(api.jiraTask!({ operation: "inspect-jira-task", executionId })).rejects.toThrow();
    await expect(api.jiraTask!({ operation: "dispatch-jira-task", executionId })).rejects.toThrow();
    expect(sender).toHaveBeenCalledTimes(0);
  } finally { await t.f.close(); }
}, 55_000);

it("issues one exact deterministic Jira Task and durably settles it before returning", async () => {
  const t = await fixture();
  const entered = deferred<void>(), release = deferred<void>();
  try {
    const { request, operations, store, intent } = await admittedTask(t);
    const { receipt } = request;
    const filter = { executionId: receipt.fence.executionId };
    const generic = new MongoExecutionTools(store, receipt.fence, async () => ({ validUntil: request.deadline, approvalRequired: true }));
    await expect(generic.markIssue(receipt, intent.idempotencyKey, request.args)).rejects.toThrow();
    const send = vi.fn<AtlassianSender>(async (url, req) => {
      expect(url.href).toBe("https://api.atlassian.com/ex/jira/" + cloudId + "/rest/api/3/issue");
      expect(req).toMatchObject({ method: "POST", redirect: "error" });
      expect(new Headers(req.headers).get("authorization")).toBe("Bearer " + access);
      expect(new Headers(req.headers).get("idempotency-key")).toBeNull();
      expect(JSON.parse(String(req.body))).toEqual({ fields: {
        project: { id: project.id }, issuetype: { id: taskType.id }, summary: request.args.summary,
        description: { version: 1, type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: request.args.description }] }] }
      } });
      expect(await t.f.db.collection("exec_attempts").findOne(filter)).toMatchObject({
        issuedAt: expect.any(String), issueDigest: expect.any(String), outcome: null
      });
      entered.resolve();
      await release.promise;
      return taskCreated();
    });
    jiraTaskSender(t, { createTask: send });
    const first = operations.createIndependentJiraTask(request);
    void first.catch(() => {});
    await Promise.race([entered.promise, first]);
    await expect(operations.createIndependentJiraTask(request)).resolves.toMatchObject({ status: "in-flight" });
    release.resolve();
    const result = await first;
    expect(result).toEqual({ status: "confirmed", executionId: receipt.fence.executionId, invocationId: receipt.invocationId,
      issue: { provider: "atlassian-jira", projectId: project.id, issueTypeId: taskType.id, issueId: "90001", issueKey: project.key + "-123" } });
    expect(await t.f.db.collection("exec_attempts").findOne(filter)).toMatchObject({ outcome: { effect: "completed" } });
    expect(await t.f.db.collection("exec_evidence").countDocuments(filter)).toBe(1);
    const restarted = (await t.attach(t.f.runtime, t.f.runtime, { operationalFixtures: true,
      currentApplication: () => writeApplication(t.f.database), jiraExecutionAuthority })).api.operational!;
    await expect(restarted.recoverIndependentJiraTask(request)).resolves.toEqual(result);
    await expect(restarted.createIndependentJiraTask(request)).resolves.toEqual(result);
    await expect(generic.retrieve(receipt.invocationId, "tool:" + receipt.attemptId)).resolves.toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  } finally { release.resolve(); await t.f.close(); }
}, 45_000);

it.each([
  ["rejected fields", () => Response.json({ errors: { summary: "Rejected by Jira" } }, { status: 400 }), "rejected"],
  ["invalid creation response", () => Response.json({ id: "90001", key: "OTHER-123" }, { status: 201 }), "operator-review-required"],
  ["unclassified server response", () => Response.json({}, { status: 502, headers: { "retry-after": "0" } }), "operator-review-required"],
  ["rate limit", () => Response.json({}, { status: 429, headers: { "retry-after": "0" } }), "operator-review-required"],
  ["lost provider acknowledgement", () => { throw new Error("fixture connection lost"); }, "operator-review-required"]
] as const)("settles %s without replaying Independent Jira creation", async (_name, reply, status) => {
  const t = await fixture();
  try {
    const { request, operations } = await admittedTask(t);
    const send = vi.fn<AtlassianSender>(async () => reply());
    jiraTaskSender(t, { createTask: send });
    await expect(operations.createIndependentJiraTask(request)).resolves.toMatchObject({ status });
    const restarted = (await t.attach(t.f.runtime, t.f.runtime, { operationalFixtures: true,
      currentApplication: () => writeApplication(t.f.database), jiraExecutionAuthority })).api.operational!;
    await expect(restarted.recoverIndependentJiraTask(request)).resolves.toMatchObject({ status });
    await expect(restarted.createIndependentJiraTask(request)).resolves.toMatchObject({ status });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await t.f.db.collection("exec_evidence").countDocuments()).toBe(0);
  } finally { await t.f.close(); }
}, 40_000);

it.each([
  ["changed Task identity", { types: [{ ...taskType, id: "10002" }] }, "fresh-approval-required", true],
  ["changed field requirements", { fields: taskFields.map(field => ({ ...field, required: true })) }, "fresh-approval-required", true],
  ["required custom field", { fields: [...taskFields, { fieldId: "customfield_10000", required: true }] }, "permission-unconfirmed", true],
  ["incomplete metadata", { incomplete: true }, "malformed-response", false],
  ["subtask", { types: [{ ...taskType, subtask: true }] }, "permission-unconfirmed", true],
  ["missing Create Issues permission", { create: false }, "permission-unconfirmed", false]
] as const)("denies dispatch for %s", async (_name, options, failure, invalidated) => {
  const t = await fixture();
  try {
    const { request, operations } = await admittedTask(t);
    jiraTaskSender(t, { ...options });
    await expect(operations.createIndependentJiraTask(request)).rejects.toMatchObject({ code: failure });
    await expect(operations.recoverIndependentJiraTask(request)).resolves.toMatchObject({
      status: invalidated ? "fresh-approval-required" : "not-issued"
    });
    expect(await t.f.db.collection("exec_attempts").findOne({})).toMatchObject({
      issuedAt: null, outcome: invalidated ? { effect: "not-executed", code: "rejected" } : null
    });
    if (invalidated) {
      jiraTaskSender(t);
      await expect(operations.createIndependentJiraTask(request)).resolves.toMatchObject({ status: "fresh-approval-required" });
    }
    expectNoJiraMutation(t);
  } finally { await t.f.close(); }
}, 40_000);

it("keeps an Independent Jira attempt unissued when its exact inputs or authority change", async () => {
  const t = await fixture();
  try {
    const { request, operations, policy, policies, execution, audit } = await admittedTask(t);
    for (const invalid of [
      { ...request, approvalId: "unrelated-approval" },
      { ...request, args: { ...request.args, description: "Changed description" } },
      { ...request, target: { ...request.target, projectId: "90000" } },
      { ...request, target: { ...request.target, binding: { ...request.target.binding, id: "unrelated-connector" } } },
      { ...request, target: { ...request.target, binding: { ...request.target.binding, cloudId: secondCloud } } },
      { ...request, target: { ...request.target, binding: { ...request.target.binding, credentialVersion: "8".repeat(64) } } },
      { ...request, target: { ...request.target, binding: { ...request.target.binding, grantGeneration: "7".repeat(64) } } }
    ]) await expect(operations.createIndependentJiraTask(invalid)).rejects.toThrow();
    const restartedHost = await t.attach(t.f.runtime, t.f.runtime, { operationalFixtures: true,
      currentApplication: () => writeApplication(t.f.database), jiraExecutionAuthority });
    const wrongWorkspace = await restartedHost.service.authenticate(t.f.actor.organisationId, "unrelated-workspace", t.proof);
    await expect(wrongWorkspace.operational!.createIndependentJiraTask(request)).rejects.toThrow();
    const restarted = restartedHost.api.operational!;
    await expect(restarted.createIndependentJiraTask(request)).rejects.toMatchObject({ code: "expired-credential" });
    await expect(restarted.recoverIndependentJiraTask(request)).resolves.toMatchObject({ status: "not-issued" });
    const records = t.f.db.collection("exec_records"), executionFilter = { executionId: execution.id };
    await records.updateOne(executionFilter, { $set: { "value.trigger": { triggerId: "scheduled", version: 1, occurrenceId: "background" } } });
    await expect(operations.createIndependentJiraTask(request)).rejects.toThrow();
    await records.updateOne(executionFilter, { $unset: { "value.trigger": "" } });
    const denied = { ...policy, effect: "deny" as const, id: "migration-dispatch-deny", name: "Deny Jira creation" };
    const withdraw = vi.fn(async () => {
      expect(await policies.commit(execution.id, denied, 1, 0, { ...audit, id: "deny-during-task", resourceId: denied.id })).toBe(true);
    });
    jiraTaskSender(t, { beforePermissions: withdraw });
    await expect(operations.createIndependentJiraTask(request)).rejects.toThrow();
    expect(withdraw).toHaveBeenCalledTimes(1);
    expect(await t.f.db.collection("exec_attempts").findOne({})).toMatchObject({ issuedAt: null, outcome: null });
    expectNoJiraMutation(t);
  } finally { await t.f.close(); }
}, 40_000);

it("recovers a stale unissued Independent Jira receipt without dispatch", async () => {
  const t = await fixture();
  try {
    const { request } = await admittedTask(t);
    t.advance(30_001);
    const restarted = (await t.attach(t.f.runtime, t.f.runtime, { operationalFixtures: true,
      currentApplication: () => writeApplication(t.f.database), jiraExecutionAuthority })).api.operational!;
    await expect(restarted.recoverIndependentJiraTask(request)).resolves.toMatchObject({ status: "not-issued" });
    await expect(restarted.recoverIndependentJiraTask(request)).resolves.toMatchObject({ status: "not-issued" });
    expect(await t.f.db.collection("exec_attempts").findOne({})).toMatchObject({
      issuedAt: null, outcome: { effect: "not-executed", code: "not-dispatched" }
    });
    expectNoJiraMutation(t);
  } finally { await t.f.close(); }
}, 40_000);

it("takes late evidence only from the original Jira dispatch after caller cancellation", async () => {
  const t = await fixture();
  const entered = deferred<void>(), release = deferred<void>();
  try {
    const { request, operations } = await admittedTask(t);
    const send = vi.fn<AtlassianSender>(async () => {
      entered.resolve();
      await release.promise;
      return taskCreated();
    });
    jiraTaskSender(t, { createTask: send });
    const cancel = new AbortController();
    const first = operations.createIndependentJiraTask(request, cancel.signal);
    void first.catch(() => {});
    await Promise.race([entered.promise, first]);
    cancel.abort();
    await expect(first).resolves.toMatchObject({ status: "operator-review-required" });
    const restarted = await t.attach(t.f.runtime, t.f.runtime, { operationalFixtures: true,
      currentApplication: () => writeApplication(t.f.database), jiraExecutionAuthority });
    await expect(restarted.api.operational!.recoverIndependentJiraTask(request)).resolves.toMatchObject({ status: "operator-review-required" });
    await expect(restarted.api.operational!.recoverIndependentJiraTask({ ...request, args: {
      ...request.args, summary: "Similar but unrelated issue"
    } })).rejects.toThrow();
    release.resolve();
    await vi.waitFor(async () => {
      await expect(restarted.api.operational!.recoverIndependentJiraTask(request)).resolves.toMatchObject({ status: "confirmed" });
    }, { timeout: 5000, interval: 50 });
    expect(await t.f.db.collection("exec_attempts").findOne({})).toMatchObject({
      outcome: { effect: "unknown", code: "cancelled" }, reconciliation: { effect: "completed" }
    });
    expect(send).toHaveBeenCalledTimes(1);
  } finally { release.resolve(); await t.f.close(); }
}, 45_000);

it("retains an issued Jira result under custody when organisation authority is withdrawn", async () => {
  const t = await fixture();
  const entered = deferred<void>(), release = deferred<void>();
  try {
    const { request, operations } = await admittedTask(t);
    const send = vi.fn<AtlassianSender>(async () => {
      entered.resolve();
      await release.promise;
      return taskCreated();
    });
    jiraTaskSender(t, { createTask: send });
    const execution = operations.createIndependentJiraTask(request);
    void execution.catch(() => {});
    await Promise.race([entered.promise, execution]);
    await jiraTaskOptIn(t, false, 1);
    release.resolve();
    await expect(execution).rejects.toThrow();
    await expect(operations.recoverIndependentJiraTask(request)).rejects.toThrow();
    expect(await t.f.db.collection("exec_attempts").findOne({})).toMatchObject({ outcome: { effect: "completed" } });
    expect(await t.f.db.collection("exec_evidence").countDocuments()).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
  } finally { release.resolve(); await t.f.close(); }
}, 45_000);

it("requires current exact human approval and an unissued foreground attempt for Jira eligibility", async () => {
  const t = await fixture();
  try {
    const { proposal, target, args, binding, operations, execution, intent, tool, policy, policies, audit, review, resolution, approve } =
      await jiraTaskProposalFixture(t);
    const refreshCalls = () => t.send.mock.calls.filter(([url]) => url.origin === "https://auth.atlassian.com").length;
    const before = refreshCalls();
    await expect(operations.prepareIndependentJiraTask(proposal)).resolves.toMatchObject({ target });
    expect(refreshCalls()).toBe(before);
    await expect(operations.requestIndependentJiraTaskApproval({ ...proposal, target: { ...target, projectId: "123" } })).rejects.toThrow();
    await expect(operations.requestIndependentJiraTaskApproval({ ...proposal, intent: { ...intent, tool: { ...tool, version: 1 } } })).rejects.toThrow();
    await expect(operations.admitIndependentJiraTask(proposal, "absent")).rejects.toThrow();
    const pending = await operations.requestIndependentJiraTaskApproval(proposal);
    expect(pending).toMatchObject({ status: "pending", minimumRole: "owner", binding: {
      argumentHash: intent.argumentsHash, invocationId: intent.invocationId, preview: { provider: "atlassian-jira", cloudId, projectId: project.id }
    } });
    await expect(operations.admitIndependentJiraTask(proposal, pending.id)).rejects.toThrow();
    await expect(operations.resolveIndependentJiraTaskApproval(review(pending), resolution(pending, "approved"))).rejects.toThrow();
    await expect(approve(pending, "approved")).resolves.toMatchObject({ status: "approved" });
    const receipt = await operations.admitIndependentJiraTask(proposal, pending.id);
    const request = { target, args, receipt, approvalId: pending.id, deadline: proposal.deadline };
    expect(IndependentJiraTaskEligibilityResultDto.parse(await operations.checkIndependentJiraTask(request))).toMatchObject({
      observation: "eligible", receipt, approvalId: pending.id, policyEpoch: 1, argumentHash: intent.argumentsHash
    });
    const attempt = await t.f.db.collection("exec_attempts").findOne({ executionId: execution.id });
    expect(attempt).toMatchObject({ issuedAt: null, outcome: null });
    expect(t.send.mock.calls.filter(([url, req]) => url.origin === "https://api.atlassian.com" && req.method !== "GET")).toEqual([]);
    const denied = { ...policy, effect: "deny" as const, id: "jira-fixture-deny", name: "Deny Jira" };
    const withdrawDuringVerification = vi.fn(async () => {
      expect(await policies.commit(execution.id, denied, 1, 0, { ...audit, id: "jira-deny-created", resourceId: denied.id })).toBe(true);
    });
    jiraTaskSender(t, { beforePermissions: withdrawDuringVerification });
    await expect(operations.checkIndependentJiraTask(request)).rejects.toMatchObject({ code: "authority-denied" });
    expect(withdrawDuringVerification).toHaveBeenCalledTimes(1);
    for (const altered of [{ ...request, args: { ...args, summary: "Changed intent" } },
      { ...request, target: { ...target, binding: { ...binding, cloudId: secondCloud } } },
      { ...request, target: { ...target, binding: { ...binding, credentialVersion: "8".repeat(64) } } },
      { ...request, target: { ...target, binding: { ...binding, grantGeneration: "7".repeat(64) } } },
      { ...request, approvalId: "other" }, { ...request, receipt: { ...receipt, ordinal: 2, attemptId: intent.invocationId + ":a2" } }]) {
      await expect(operations.checkIndependentJiraTask(altered)).rejects.toMatchObject({ code: "authority-denied" });
    }
    await jiraTaskOptIn(t, false, 1);
    await expect(operations.checkIndependentJiraTask(request)).rejects.toThrow();
    const currentSetup = await t.f.db.collection("atlassian_connector_setups").findOne({ id: binding.id });
    expect(currentSetup?.data.progress).toBe("operational");
  } finally { await t.f.close(); }
}, 45_000);



function expectNoJiraMutation(t: TestFixture) {
  expect(t.send.mock.calls.filter(([url, req]) => url.origin === "https://api.atlassian.com" && req.method !== "GET")).toEqual([]);
}

type JiraProposal = ReturnType<typeof IndependentJiraTaskProposalDto.parse>;

async function cancelJiraAttempt(t: TestFixture, store: MongoExecutionStore, proposal: JiraProposal) {
  const { fence } = proposal, executionId = fence.executionId;
  const row = await t.f.db.collection("exec_records").findOne({ executionId });
  const requested = await store.requestCancellation(executionId, row!.value.revision);
  expect(requested.status).toBe("updated");
  if (requested.status !== "updated") throw Error("Cancellation unavailable");
  if (requested.execution.status !== "cancelled") {
    expect(await store.transition(fence, requested.execution.revision, "cancelled", { status: "cancelled" }))
      .toMatchObject({ status: "updated" });
  }
  expect(await t.f.db.collection("exec_attempts").findOne({ executionId })).toMatchObject({
    issuedAt: null, outcome: { effect: "not-executed", code: "not-dispatched" }
  });
  expect(await t.f.db.collection("exec_attempts").countDocuments({ executionId })).toBe(1);
}

it.each(["pending", "approved", "consumed"] as const)("recovers after a Jira access token expires with %s approval", async status => {
  const t = await fixture();
  try {
    const { proposal, start, operations, approve, store } = await jiraTaskProposalFixture(t, { refreshSeconds: 5 });
    const pending = await operations.requestIndependentJiraTaskApproval(proposal);
    if (status !== "pending") await approve(pending, "approved");
    const receipt = status === "consumed" ? await operations.admitIndependentJiraTask(proposal, pending.id) : null;
    t.advance(5001);
    if (receipt) {
      await expect(operations.checkIndependentJiraTask({ target: proposal.target, args: proposal.args, receipt,
        approvalId: pending.id, deadline: proposal.deadline })).rejects.toMatchObject({ code: "expired-credential" });
      await cancelJiraAttempt(t, store, proposal);
    } else {
      await expect(operations.admitIndependentJiraTask(proposal, pending.id)).rejects.toMatchObject({ code: "expired-credential" });
      expect(await t.f.db.collection("exec_attempts").countDocuments({ executionId: proposal.fence.executionId })).toBe(0);
    }
    const draft = receipt ? (await start(proposal.target)).proposal : proposal;
    const { target } = await operations.prepareIndependentJiraTask(draft);
    expect(target.binding.credentialVersion).not.toBe(proposal.target.binding.credentialVersion);
    await expect(operations.admitIndependentJiraTask({ ...proposal, target }, pending.id)).rejects.toThrow();
    if (status === "pending") await expect(approve(pending, "approved")).rejects.toThrow();
    await expect(operations.requestIndependentJiraTaskApproval({ ...proposal, target })).rejects.toThrow();
    const replacement = receipt ? { ...draft, target } : (await start(target)).proposal;
    const fresh = await operations.requestIndependentJiraTaskApproval(replacement);
    await approve(fresh, "approved", replacement);
    const successor = await operations.admitIndependentJiraTask(replacement, fresh.id);
    await expect(operations.checkIndependentJiraTask({ target, args: replacement.args, receipt: successor,
      approvalId: fresh.id, deadline: replacement.deadline })).resolves.toMatchObject({ observation: "eligible" });
    expect(await t.f.db.collection("exec_attempts").findOne({ executionId: replacement.fence.executionId }))
      .toMatchObject({ issuedAt: null, outcome: null });
    expectNoJiraMutation(t);
  } finally { await t.f.close(); }
}, 90_000);

it("keeps an approval that expires during Jira preparation unusable", async () => {
  const t = await fixture();
  try {
    const { proposal, operations, approve } = await jiraTaskProposalFixture(t, { refreshSeconds: 5 });
    const pending = await operations.requestIndependentJiraTaskApproval({ ...proposal, deadline: t.testClock.now().getTime() + 8000 });
    t.advance(5001);
    jiraTaskSender(t, { beforeRefresh: async () => { t.advance(3000); } });
    const ready = await operations.prepareIndependentJiraTask(proposal);
    expect(t.testClock.now().getTime()).toBeGreaterThan(Date.parse(pending.expiresAt));
    await expect(approve(pending, "approved")).rejects.toThrow();
    await expect(operations.admitIndependentJiraTask({ ...proposal, target: ready.target }, pending.id)).rejects.toThrow();
    expect(await t.f.db.collection("exec_attempts").countDocuments()).toBe(0);
    expectNoJiraMutation(t);
  } finally { await t.f.close(); }
}, 90_000);

it.each(["overlap", "organisation-withdrawal"] as const)("keeps canonical Jira preparation custody during %s", async scenario => {
  const t = await fixture();
  try {
    const { proposal, operations } = await jiraTaskProposalFixture(t, { refreshSeconds: 5 });
    t.advance(5001);
    const entered = deferred<void>(), release = deferred<void>();
    const beforeRefresh = vi.fn(async () => { entered.resolve(); await release.promise; });
    jiraTaskSender(t, { beforeRefresh });
    const first = operations.prepareIndependentJiraTask(proposal);
    // Attach a rejection handler before driving the independent mutation.
    void first.catch(() => {});
    try {
      await Promise.race([entered.promise, first]);
      if (scenario === "overlap") {
        await expect(operations.prepareIndependentJiraTask(proposal)).rejects.toMatchObject({ code: "unknown-refresh-exchange" });
      } else {
        await jiraTaskOptIn(t, false, 1);
      }
    } finally { release.resolve(); }
    if (scenario === "overlap") {
      await expect(first).resolves.toMatchObject({ target: { binding: { id: proposal.target.binding.id } } });
      const successor = await operations.binding({ id: proposal.target.binding.id });
      expect(successor.credentialVersion).not.toBe(proposal.target.binding.credentialVersion);
    } else {
      await expect(first).rejects.toMatchObject({ code: "unknown-refresh-exchange" });
      await expect(operations.requestIndependentJiraTaskApproval(proposal)).rejects.toThrow();
      expect(await t.f.db.collection("atlassian_refresh_attempts").findOne({
        "previous.versionId": proposal.target.binding.credentialVersion
      })).toMatchObject({ outcome: { phase: "dispatched" } });
    }
    expect(beforeRefresh).toHaveBeenCalledTimes(1);
    expect(await t.f.db.collection("exec_approvals").countDocuments()).toBe(0);
    expectNoJiraMutation(t);
  } finally { await t.f.close(); }
}, 90_000);

it("recovers a cold protected worker through exact successor preparation and fresh approval", async () => {
  const t = await fixture();
  try {
    const { proposal, operations, start, approve, store } = await jiraTaskProposalFixture(t);
    const pending = await operations.requestIndependentJiraTaskApproval(proposal);
    await approve(pending, "approved");
    const receipt = await operations.admitIndependentJiraTask(proposal, pending.id);
    const restarted = (await t.attach(t.f.runtime, t.f.runtime, { operationalFixtures: true,
      currentApplication: () => writeApplication(t.f.database), jiraExecutionAuthority })).api.operational!;
    const calls = t.send.mock.calls.length;
    await expect(restarted.binding({ id: proposal.target.binding.id })).resolves.toEqual(proposal.target.binding);
    await expect(restarted.checkIndependentJiraTask({ target: proposal.target, args: proposal.args, receipt,
      approvalId: pending.id, deadline: proposal.deadline })).rejects.toMatchObject({ code: "expired-credential" });
    expect(t.send).toHaveBeenCalledTimes(calls);
    const { target } = await restarted.prepareIndependentJiraTask(proposal);
    expect(target.binding.credentialVersion).not.toBe(proposal.target.binding.credentialVersion);
    expect(target.binding.grantGeneration).toBe(proposal.target.binding.grantGeneration);
    await expect(restarted.admitIndependentJiraTask({ ...proposal, target }, pending.id)).rejects.toThrow();
    await cancelJiraAttempt(t, store, proposal);
    const next = (await start(target)).proposal;
    await expect(restarted.admitIndependentJiraTask(next, pending.id)).rejects.toThrow();
    const fresh = await restarted.requestIndependentJiraTaskApproval(next);
    expect(fresh.binding.preview).not.toEqual(pending.binding.preview);
    await approve(fresh, "approved", next);
    const nextReceipt = await restarted.admitIndependentJiraTask(next, fresh.id);
    expect(nextReceipt).toMatchObject({ ordinal: 1 });
    expect(nextReceipt.invocationId).not.toBe(receipt.invocationId);
    await expect(restarted.checkIndependentJiraTask({ target, receipt: nextReceipt, args: next.args,
      deadline: next.deadline, approvalId: fresh.id })).resolves.toMatchObject({ observation: "eligible" });
    expect(await t.f.db.collection("exec_approvals").findOne({ "value.id": pending.id }))
      .toMatchObject({ value: { status: "consumed", binding: pending.binding, consumption: { receipt } } });
    expect(await t.f.db.collection("exec_attempts").findOne({ executionId: next.fence.executionId }))
      .toMatchObject({ issuedAt: null, outcome: null });
    expectNoJiraMutation(t);
  } finally { await t.f.close(); }
}, 90_000);

it("contends on the workspace fence for an unrelated policy that advances the global epoch", async () => {
  const t = await fixture();
  try {
    const { policy, execution, audit } = await jiraTaskProposalFixture(t);
    const actor = t.f.actor;
    const store = new MongoExecutionStore(t.f.runtime, actor, execution.simulationGeneration, {
      check: async () => ({ revision: 1, role: "owner", validUntil: Infinity })
    }, t.testClock, { next: prefix => prefix + "-policy-fence" });
    const example = { ...policy, id: "unrelated-fixture-policy", tool: { kind: "family" as const, id: "unrelated-tool" } };
    const workspace = { organisationId: actor.organisationId, workspaceId: actor.workspaceId };
    const modes = t.f.db.collection("workspace_modes");
    const before = await modes.findOne(workspace);
    expect(before).not.toBeNull();
    expect(await new MongoExecutionPolicies(store).commit(execution.id, example, 1, 0,
      { ...audit, id: "unrelated-fixture-audit", resourceId: example.id })).toBe(true);
    expect(await t.f.db.collection("exec_policies").findOne({ ...workspace, epoch: 2 })).not.toBeNull();
    expect((await modes.findOne(workspace))?.fence).toBe(before!.fence + 1);
  } finally { await t.f.close(); }
}, 40_000);


it.each(["family", "exact", "governing", "approval rule", "retirement", "unrelated epoch",
  "reviewer membership", "reviewer account", "reviewer scoped grant", "organisation opt-in"] as const)(
  "rejects a paused Jira eligibility check after %s changes", async change => {
    const t = await fixture();
    try {
      const { proposal, operations, approve, policies, policy, audit, execution, store } =
        await jiraTaskProposalFixture(t, { family: change === "family" });
      const pending = await operations.requestIndependentJiraTaskApproval(proposal);
      await approve(pending, "approved");
      const receipt = await operations.admitIndependentJiraTask(proposal, pending.id);
      const request = { target: proposal.target, args: proposal.args, deadline: proposal.deadline, approvalId: pending.id, receipt };

      const entered = deferred<void>(), release = deferred<void>();
      const beforePermissions = vi.fn(async () => { entered.resolve(); await release.promise; });
      jiraTaskSender(t, { beforePermissions });
      const observing = operations.checkIndependentJiraTask(request);
      void observing.catch(() => {});
      try {
        await Promise.race([entered.promise, observing]);
        if (change === "organisation opt-in") {
          await jiraTaskOptIn(t, false, 1);
        } else if (change === "reviewer membership" || change === "reviewer account" || change === "reviewer scoped grant") {
          const { organisationId, workspaceId, principalId } = t.f.actor, reviewer = t.f.second.principalId;
          await t.f.runtime.transaction("fixture-change-reviewer-authority", async tx => {
            const state = new IamState(tx, organisationId), platform = new IamPlatform(state), revision = await state.revision();
            const event = { ...audit, id: "fixture-reviewer-withdrawal", timestamp: t.testClock.now().toISOString() };
            if (change === "reviewer membership") {
              const membership = await platform.memberships.findByWorkspaceAndUser(workspaceId, reviewer);
              expect(await platform.removeMember(workspaceId, membership!.id, t.testClock.now(),
                { ...event, action: "membership:remove", resourceType: "membership", resourceId: membership!.id }, revision)).toBe("updated");
            } else if (change === "reviewer account") {
              const { user } = (await state.account({ id: reviewer }))!;
              expect(await platform.updateUser(user, { ...user, status: "suspended", updatedAt: event.timestamp }, null, true, t.testClock.now(),
                { ...event, workspaceId: null, action: "user:suspend", resourceType: "user", resourceId: reviewer }, revision)).toBe("updated");
            } else {
              const grant = { id: "jira-reviewer-deny", workspaceId, resourceType: "connector", resourceId: proposal.target.binding.id,
                subjectType: "user", subjectId: reviewer, actions: ["connector:read"], effect: "deny", createdBy: principalId,
                createdAt: event.timestamp, expiresAt: null } as const;
              expect(await platform.addGrant({ ...grant, actions: [...grant.actions] },
                { ...event, action: "resource-grant:add", resourceType: "resource-grant", resourceId: grant.id }, revision)).toBe("created");
            }
          });
        } else {
          const changed = { ...policy, revision: 2, name: "Revised Jira policy" };
          if (change === "retirement") {
            expect(await policies.commit(execution.id, { id: policy.id, organisationId: policy.organisationId, workspaceId: policy.workspaceId,
              revision: 2, status: "retired" }, 1, 1, { ...audit, id: "jira-retired", action: "tool-policy:retire" })).toBe(true);
          } else if (change === "unrelated epoch") {
            const unrelated = { ...policy, id: "fixture-unrelated", tool: { kind: "family" as const, id: "another-tool" } };
            expect(await policies.commit(execution.id, unrelated, 1, 0,
              { ...audit, id: "jira-unrelated", resourceId: unrelated.id })).toBe(true);
          } else {
            const revised: ToolPermissionPolicy = change === "family" || change === "exact" ? { ...changed, status: "disabled" } :
              change === "approval rule" ? { ...changed, effect: "approval-required", approval: { minimumRole: "editor", lifetimeMs: 15_000 } } : changed;
            expect(await policies.commit(execution.id, revised, 1, 1, { ...audit, id: "jira-policy-updated",
              action: revised.status === "disabled" ? "tool-policy:disable" : "tool-policy:update" })).toBe(true);
          }
        }
      } finally { release.resolve(); }
      await expect(observing).rejects.toMatchObject({ code: "authority-denied" });
      expect(beforePermissions).toHaveBeenCalledTimes(1);
      await expect(operations.admitIndependentJiraTask(proposal, pending.id)).rejects.toThrow();
      expect(await t.f.db.collection("exec_approvals").findOne({ "value.id": pending.id }))
        .toMatchObject({ value: { status: "consumed", epoch: pending.epoch, binding: pending.binding } });
      if (change === "exact") await cancelJiraAttempt(t, store, proposal);
      else expect(await t.f.db.collection("exec_attempts").findOne({ executionId: execution.id }))
        .toMatchObject({ issuedAt: null, outcome: null });
      expectNoJiraMutation(t);
    } finally { await t.f.close(); }
  }, 45_000
);

it("classifies an unissued Independent Jira attempt after foreground lease replacement", async () => {
  const t = await fixture();
  try {
    const { proposal, operations, approve, store, execution } = await jiraTaskProposalFixture(t, { leaseMs: 6000 });
    const pending = await operations.requestIndependentJiraTaskApproval(proposal);
    await approve(pending, "approved");
    const receipt = await operations.admitIndependentJiraTask(proposal, pending.id);
    t.advance(6001);
    const next = await store.acquireLease(execution.id, "replacement-jira-worker", 15_000);
    if (next.status !== "acquired") throw Error("Replacement lease unavailable");
    const row = await t.f.db.collection("exec_records").findOne({ executionId: execution.id });
    expect(await store.transition(next.lease, row!.value.revision, "running", null)).toMatchObject({ status: "updated" });
    const ledger = new MongoExecutionTools(store, next.lease, async () => { throw Error("Recovery has no dispatch authority"); });
    expect(await ledger.recover(receipt.invocationId)).toMatchObject({ status: "decision", record: { status: "failed", attempts: [
      { ordinal: 1, evidence: { effect: "not-executed", code: "not-dispatched" } }
    ] } });
    await expect(operations.checkIndependentJiraTask({ target: proposal.target, args: proposal.args, receipt,
      approvalId: pending.id, deadline: proposal.deadline })).rejects.toMatchObject({ code: "authority-denied" });
    expect(await t.f.db.collection("exec_attempts").countDocuments({ executionId: execution.id })).toBe(1);
    expectNoJiraMutation(t);
  } finally { await t.f.close(); }
}, 45_000);

it("keeps one canonical refresh owner across the read and write Jira profiles", async () => {
  const t = await fixture();
  try {
    await jiraTaskOptIn(t, true);
    jiraTaskSender(t);
    const writing = await operationalEnrollment(t, jiraTaskCreationOAuthProfile, {
      currentApplication: () => writeApplication(t.f.database)
    });
    const writePin = await writing.operations.activate(command(writing.verified, "activate-write"));
    t.send.mockImplementation(async (url, req) => response(url, req));
    const reader = await writing.api.create({ operationId: "competing-read-create", profile: "jira" });
    const started = await writing.api.begin(command(reader, "competing-read-consent"));
    const handle = await writing.service.stageCallback(t.f.actor.organisationId, t.callback(started.authorizationUrl));
    const exchanged = await writing.api.continueCallback(handle);
    await expect(selectSite(writing.api, exchanged, cloudId, "competing-read-site")).rejects.toMatchObject({ code: "grant-conflict" });
    await expect(writing.api.status({ id: reader.id })).resolves.toMatchObject({ progress: "grant_conflict" });
    await expect(writing.operations.binding({ id: writePin.id })).resolves.toEqual(writePin);
    const current = await writing.api.status({ id: writePin.id });
    let retired = await writing.api.retire(command(current, "retire-write"));
    await expect(writing.operations.binding({ id: writePin.id })).rejects.toMatchObject({ code: "not_found" });
    for (let step = 0; step < 4 && retired.retirement === "due"; step++) {
      retired = await writing.api.recoverRetirement(command(retired, "retire-write-" + step));
    }
    expect(retired).toMatchObject({ progress: "reauthorization_required", retirement: "scheduled" });
    expect(await t.f.db.collection("atlassian_grant_reservations").findOne({ id: writePin.grantGeneration }))
      .toMatchObject({ kind: "closed" });
  } finally { await t.f.close(); }
}, 30_000);

it.each(["denied", "expired"] as const)("blocks admission when the Independent Jira approval is %s", async decision => {
  const t = await fixture();
  try {
    const { proposal, operations, execution, approve } = await jiraTaskProposalFixture(t);
    const pending = await operations.requestIndependentJiraTaskApproval(proposal);
    const filter = { workspaceId: t.f.actor.workspaceId, userId: t.f.second.principalId };
    await t.f.db.collection("iam_memberships").updateOne(filter, { $set: { role: "viewer" } });
    await expect(approve(pending, "approved")).rejects.toThrow();
    await t.f.db.collection("iam_memberships").updateOne(filter, { $set: { role: "owner" } });
    await expect(approve(pending, decision === "expired" ? "approved" : "denied")).resolves.toMatchObject({
      status: decision === "expired" ? "approved" : "denied"
    });
    if (decision === "expired") t.advance(25_000);
    await expect(operations.admitIndependentJiraTask({ ...proposal, deadline: proposal.deadline + 4_000 }, pending.id)).rejects.toThrow();
    expect(await t.f.db.collection("exec_attempts").countDocuments({ executionId: execution.id })).toBe(0);
  } finally { await t.f.close(); }
}, 35_000);

it("denies Jira eligibility while exact refresh custody is uncertain or requires reauthorization", async () => {
  const t = await fixture();
  try {
    const { proposal, target, args, binding, operations, approve } = await jiraTaskProposalFixture(t);
    const pending = await operations.requestIndependentJiraTaskApproval(proposal);
    await approve(pending, "approved");
    const receipt = await operations.admitIndependentJiraTask(proposal, pending.id);
    const request = { target, args, receipt, approvalId: pending.id, deadline: proposal.deadline };
    const previous = reference.parse((await t.f.db.collection("connector_credential_versions")
      .findOne({ credentialId: binding.credentialId, "ref.versionId": binding.credentialVersion }))?.ref);
    const doc = { schemaVersion: 1, id: fingerprint([binding.grantGeneration, previous.versionId]), generation: binding.grantGeneration,
      previous, attemptId: "interrupted-refresh", authority: "b".repeat(64), fence: 1,
      changedAt: t.testClock.now().getTime(), deadline: t.testClock.now().getTime() + 1000 };
    const journal = t.f.db.collection("atlassian_refresh_attempts");
    const intent = { ref: { ...previous, versionId: "f".repeat(64) }, proof: "a".repeat(64) };
    const calls = t.send.mock.calls.length;
    await journal.insertOne({ ...doc, outcome: { phase: "storage-uncertain", intent } });
    await expect(operations.checkIndependentJiraTask(request)).rejects.toMatchObject({ code: "authority-denied" });
    // A cold worker delegates the unresolved state to the canonical refresh claim path.
    const restarted = (await t.attach(t.f.runtime, t.f.runtime, { operationalFixtures: true,
      currentApplication: () => writeApplication(t.f.database), jiraExecutionAuthority })).api.operational!;
    await expect(restarted.prepareIndependentJiraTask(proposal)).rejects.toMatchObject({ code: "refresh-storage-pending" });
    await journal.updateOne({ id: doc.id }, { $set: { outcome: { phase: "reauthorization-required", intent,
      reason: "successor-not-admitted" } } });
    await expect(restarted.prepareIndependentJiraTask(proposal)).rejects.toMatchObject({ code: "reauthorization-required" });
    await expect(operations.checkIndependentJiraTask(request)).rejects.toMatchObject({ code: "authority-denied" });
    expect(t.send).toHaveBeenCalledTimes(calls);
  } finally { await t.f.close(); }
}, 40_000);

type ConfluencePageState = "current" | "moved" | "restricted" | "changed" | "unlisted";
function confluenceFixture(t: TestFixture, childState: (id: string) => ConfluencePageState = () => "current", count = 1) {
  const child = { ...page,id: "page-child",parentId: page.id,parentType: "page",title: "Fixture child" };
  const children = Array.from({ length: count }, (_, i) => i === 0 ? child : { ...child,id: "page-child-" + i });
  let generation = 0;
  const exchange = setRefresh(t,() => refreshResponse(rotated + "-confluence-" + ++generation));
  const fallback = t.send.getMockImplementation()!;
  t.send.mockImplementation(async (url,init) => {
    const descendants = "/api/v2/pages/" + page.id + "/descendants", spacePages = "/api/v2/spaces/" + space.id + "/pages";
    const route = url.pathname.endsWith(descendants) ? descendants : url.pathname.endsWith(spacePages) ? spacePages : null;
    if (route) {
      const listed = route === spacePages ? [page,...children] : children;
      const results = listed.filter(({ id }) => childState(id) !== "unlisted").map(({ id }) => ({ id,type: "page" }));
      if (results.length <= 8) return Response.json({ results });
      if (url.searchParams.has("cursor")) {
        expect(url.searchParams.get("cursor")).toBe("fixture-next");
        return Response.json({ results: results.slice(5) });
      }
      return Response.json({ results: results.slice(0,5),
        _links: { next: "/wiki" + route + "?limit=50&cursor=fixture-next" } });
    }
    const target = url.pathname.endsWith("/api/v2/pages/" + page.id) ? page :
      children.find(({ id }) => url.pathname.endsWith("/api/v2/pages/" + id));
    if (!target) return fallback(url,init);
    const state = target.id === page.id ? "current" : childState(target.id);
    if (state === "restricted") return new Response(null,{ status: 404 });
    const observed = state === "moved" ? { ...target,parentId: "outside-tree" } :
      state === "changed" ? { ...target,version: { number: 5 } } : target;
    return Response.json({ ...observed,...(url.searchParams.has("body-format") && { body: {
      atlas_doc_format: { representation: "atlas_doc_format",value: JSON.stringify({ type: "doc",version: 1,content: [
        { type: "paragraph",content: [{ type: "text",text: "Confluence fixture evidence" }] }
      ] }) }
    } }) });
  });
  return { child,exchange };
}

function confluenceApplication(registry: string) {
  return () => ({ ...application,profiles: [...application.profiles,"confluence-trees-v1"],grantRegistryDatabase: registry });
}

async function admitConfluenceRead(t: TestFixture, workload: NonNullable<Api["operational"]>, pin: AtlassianOperationalBinding,
  operation: ConfluenceReadId, args: ModelJsonObject, id: string, sequence = 1) {
  const clock = t.testClock;
  const { definition } = confluenceReadRegistrations({ createdBy: t.f.actor.principalId,createdAt: clock.now().toISOString() },workload,clock)
    .find(row => row.definition.id === operation)!;
  const { store,lease,intent,ids,execution } = await jiraExecutionProposal(t,pin,definition,args,{ id },[id],sequence,30_000);
  const ledger = new MongoExecutionTools(store,lease,async () => ({ approvalRequired: false,validUntil: clock.now().getTime() + 30_000 }));
  const record = await ledger.ensureIntent(intent);
  if (record.status !== "created") throw Error("Fixture invocation missing");
  const attempt = await ledger.claim(intent.invocationId,record.record.revision);
  if (attempt.status !== "admitted") throw Error("Fixture attempt missing");
  return { ledger,ids,store,execution,request: { ...pin,operation,args,resources: [id],receipt: attempt.receipt,
    deadline: clock.now().getTime() + 30_000,requestBudget: 174 } };
}

it("M6.10e publishes and reauthorizes exact tree content from a canonical foreground invocation", async () => {
  const t = await fixture();
  try {
    const { operations,verified } = await operationalEnrollment(t,"confluence-trees-v1",{
      confluenceExecutionAuthority: jiraExecutionAuthority,currentApplication: confluenceApplication(t.f.database)
    });
    const pin = await operations.activate(command(verified,"activate"));
    let state: "current" | "moved" | "restricted" = "current";
    const { child,exchange } = confluenceFixture(t,() => state);
    const admitted = await admitConfluenceRead(t,operations,pin,"confluence.page.get",
      { pageId: child.id,scope: { kind: "tree",spaceId: space.id,rootId: page.id } },"tree:" + page.id);
    const { gateway,context } = await fixtureReadGateway(t,admitted,operations,"confluence");
    const { receipt,args } = admitted.request;
    const invocation = (await admitted.ledger.find(receipt.invocationId))!;
    const resource = await gateway.selectResource(context,invocation.tool,args);
    const resultRef = "tool:" + receipt.attemptId;
    await expect(gateway.dispatch(context,{ tool: invocation.tool, resource, arguments: args, receipt,
      idempotencyKey: invocation.idempotencyKey })).resolves.toEqual({ effect: "completed",resultRef });
    expect(exchange).toHaveBeenCalledTimes(1);
    const stored = await admitted.ledger.retrieve(receipt.invocationId,resultRef);
    const result = atlassianConfluenceEvidence.parse(stored?.value);
    expect(result.result).toMatchObject({ page: { id: child.id,version: 4,parentId: page.id },content: "Confluence fixture evidence" });
    const replay = { ...admitted.request,...result.binding };
    await expect(gateway.retrieve(context,receipt.invocationId,resultRef)).resolves.toEqual(result.result);
    state = "moved";
    await expect(operations.retrieveConfluence(replay)).rejects.toMatchObject({ code: "page-inaccessible" });
    t.send.mockClear();
    await expect(operations.readConfluence({ ...admitted.request,...result.binding,cloudId: secondCloud }))
      .rejects.toMatchObject({ code: "authority-denied" });
    expect(t.send).not.toHaveBeenCalled();
  } finally { await t.f.close(); }
},45_000);

it("M6.10e denies tree discovery from a legacy page enrollment despite the site's wider returned scope", async () => {
  const t = await fixture();
  try {
    const { operations,verified } = await operationalEnrollment(t,"confluence-pages",{ confluenceExecutionAuthority: jiraExecutionAuthority });
    const pin = await operations.activate(command(verified,"activate"));
    const admitted = await admitConfluenceRead(t,operations,pin,"confluence.page.descendants.list",
      { spaceId: space.id,rootId: page.id },"tree:" + page.id);
    t.send.mockClear();
    await expect(operations.readConfluence(admitted.request)).rejects.toMatchObject({ code: "authority-denied" });
    expect(t.send).not.toHaveBeenCalled();
  } finally { await t.f.close(); }
},30_000);

type ConfluenceChannel = NonNullable<Awaited<ReturnType<typeof composeAtlassianOnboarding>>["knowledge"]>;
const confluenceProofHash = (value: string) => createHash("sha256").update(value).digest("base64url");

function confluenceKnowledgeFixture(t: TestFixture, initial: ConfluenceChannel) {
  const { organisationId,workspaceId } = t.f.actor;
  const p = { id: workspaceId };
  let next = 0, confluenceSources = initial, indexFails = false;
  let syntheticConfluenceReviewEntitlements: Parameters<typeof durableKnowledge>[6]["syntheticConfluenceReviewEntitlements"];
  function call(operation: keyof ReturnType<typeof durableKnowledge>["handlers"], params: unknown, body?: unknown,
    credentials = t.proof) {
    const host = durableKnowledge(t.f.runtime,organisationId,t.testClock,{ next: prefix => prefix + "-" + ++next },workspaceId,
      async (iam, token, csrf) => {
        const session = await iam.session({ secretHash: confluenceProofHash(token),
          ...(csrf && { csrfSecretHash: confluenceProofHash(csrf) }) },t.testClock.now());
        const account = session && await iam.account({ id: session.userId });
        if (!session || !account || account.user.status !== "active" ||
            account.credential.credentialVersion !== session.credentialVersion) throw Error("Fixture session unavailable");
        return { user: account.user,sessionId: session.id,deadline: Date.parse(session.expiresAt) };
      },{ confluenceSources, failIndex: () => indexFails,
        ...(syntheticConfluenceReviewEntitlements && { syntheticConfluenceReviewEntitlements }) });
    return host.handlers[operation]!({ params,query: {},contentType: "application/json",clientKey: "confluence-fixture",
      body: body === undefined ? undefined : JSON.stringify(body),...credentials,trustedOrigin: true,requestId: "confluence-" + ++next })
      .then(async result => { await host.disclose(); return result; });
  }
  async function create(connectorId: string, includeChildren = true) {
    const configuration = { pageUrl: null,space: null,pageId: page.id,includeChildren };
    const result = await call("createSource",p,{ type: "confluence",name: "Fixture source",connectorId,configuration });
    return apiContract.createSource.responses[201].parse(result.body).data;
  }
  return { call,workspaceId,p,create,setChannel: (next: ConfluenceChannel) => { confluenceSources = next; },
    setEntitlements: (next: typeof syntheticConfluenceReviewEntitlements) => { syntheticConfluenceReviewEntitlements = next; },
    setIndexFailure: (next: boolean) => { indexFails = next; } };
}

async function confluenceKnowledgeEnrollment(t: TestFixture, kind: "page" | "page-tree" | "spaces" = "page-tree") {
  await t.f.db.collection("iam_workspaces").updateOne({ id: t.f.actor.workspaceId },{ $set: { type: "knowledge" } });
  const settings: Partial<AtlassianOnboardingConfiguration> = {
    operationalFixtures: true,currentApplication: confluenceApplication(t.f.database)
  };
  const enrolled = await operationalEnrollment(t,kind === "page-tree" ? "confluence-trees-v1" : "confluence-pages",settings,t.f.runtime,kind);
  const pin = await enrolled.operations.activate(command(enrolled.verified,"activate"));
  return { ...enrolled,pin,settings,host: confluenceKnowledgeFixture(t,enrolled.service.knowledge!) };
}

it("M6.10e-R01 advances beyond the first bounded Confluence batch across lost acknowledgement and worker restart", async () => {
  const t = await fixture();
  try {
    const { pin,host,settings } = await confluenceKnowledgeEnrollment(t);
    const { exchange } = confluenceFixture(t,undefined,9);
    const source = await host.create(pin.id);
    const p = { ...host.p,sourceId: source.id };
    const sync = async () => apiContract.syncSource.responses[200].parse((await host.call("syncSource",p,{})).body).data;
    const transaction = t.f.runtime.transaction.bind(t.f.runtime);
    let dropped = false;
    const lost = vi.spyOn(t.f.runtime,"transaction").mockImplementation(async (...args) => {
      const result = await transaction(...args);
      if (!dropped && args[0] === "knowledge-source-sync") {
        dropped = true;
        throw new PersistenceError("unknown_outcome");
      }
      return result;
    });
    const first = await sync().finally(() => lost.mockRestore());
    expect(dropped).toBe(true);
    expect(first).toMatchObject({ outcome: "partial",source: { syncStatus: "syncing",currentSnapshotIds: [],lastSuccessfulSyncAt: null },job: null });
    expect(first.snapshots).toHaveLength(8);
    expect(await t.f.db.collection("knowledge_jobs").countDocuments()).toBe(0);
    await host.call("createQuickNote",host.p,{ title: "Other Knowledge work",content: "Independent of the continuation",tags: [] });
    const restarted = await t.attach(t.f.runtime,t.f.runtime,settings);
    host.setChannel(restarted.service.knowledge!);
    const second = await sync();
    expect(exchange).toHaveBeenCalled();
    expect(second.snapshots).toHaveLength(2);
    expect(second.source.currentSnapshotIds).toEqual([...first.snapshots,...second.snapshots].map(row => row.id));
    expect(second.job).toMatchObject({ status: "queued",snapshotIds: second.source.currentSnapshotIds });
    const history = apiContract.listSourceSnapshots.responses[200].parse((await host.call("listSourceSnapshots",p)).body).data;
    expect(history.map(item => item.id)).toEqual(second.source.currentSnapshotIds);
    expect(await t.f.db.collection("source_bindings").findOne({ id: source.id })).not.toHaveProperty("confluenceCheckpoint");

    const replayFirst = await sync(), replayLast = await sync();
    expect(replayFirst).toMatchObject({ outcome: "partial",snapshots: [],job: null });
    expect(replayFirst.source.currentSnapshotIds).toEqual(second.source.currentSnapshotIds);
    expect(replayLast).toMatchObject({ outcome: "unchanged",snapshots: [],job: null });
    expect(await t.f.db.collection("knowledge_snapshots").countDocuments()).toBe(10);
    expect(await t.f.db.collection("knowledge_jobs").countDocuments()).toBe(1);
  } finally { await t.f.close(); }
},120_000);

it("M6.10e-R01 continues a paginated selected space without relying on tree consent", async () => {
  const t = await fixture();
  try {
    const { pin,host } = await confluenceKnowledgeEnrollment(t,"spaces");
    confluenceFixture(t,undefined,8);
    const created = await host.call("createSource",host.p,{ type: "confluence",name: "Selected space",connectorId: pin.id,
      configuration: { pageUrl: null,space: space.id,pageId: null,includeChildren: false } });
    const source = apiContract.createSource.responses[201].parse(created.body).data;
    const p = { ...host.p,sourceId: source.id };
    const sync = async () => apiContract.syncSource.responses[200].parse((await host.call("syncSource",p,{})).body).data;
    const first = await sync(), last = await sync();
    expect(first).toMatchObject({ outcome: "partial",job: null,source: { currentSnapshotIds: [] } });
    expect(first.snapshots).toHaveLength(8);
    expect(last.snapshots).toHaveLength(1);
    expect(last.source.currentSnapshotIds).toHaveLength(9);
    expect(last.job?.status).toBe("queued");
    expect(t.send.mock.calls.filter(([url]) => url.searchParams.get("cursor") === "fixture-next")).toHaveLength(2);
    expect(t.send.mock.calls.some(([url]) => url.pathname.endsWith("/descendants"))).toBe(false);
  } finally { await t.f.close(); }
},90_000);

it("M6.10e-R01 finishes at the eight-page boundary and preserves membership through movement and version changes", async () => {
  const t = await fixture();
  try {
    const { pin,host } = await confluenceKnowledgeEnrollment(t);
    let state: ConfluencePageState = "current";
    const { child } = confluenceFixture(t,id => id === "page-child" ? state : "current",7);
    const source = await host.create(pin.id);
    const p = { ...host.p,sourceId: source.id };
    const sync = async () => apiContract.syncSource.responses[200].parse((await host.call("syncSource",p,{})).body).data;
    const first = await sync();
    expect(first).toMatchObject({ outcome: "created",source: { syncStatus: "succeeded" },job: { status: "queued" } });
    expect(first.snapshots).toHaveLength(8);
    expect(await t.f.db.collection("source_bindings").findOne({ id: source.id })).not.toHaveProperty("confluenceCheckpoint");

    state = "moved";
    t.send.mockClear();
    const partial = await sync();
    expect(partial.source.currentSnapshotIds).toEqual(first.source.currentSnapshotIds);
    expect(partial.job).toMatchObject({ status: "failed" });
    expect(t.send.mock.calls.some(([url]) => url.pathname.endsWith("/pages/" + child.id) && url.searchParams.has("body-format"))).toBe(false);
    state = "unlisted";
    const omitted = await sync();
    expect(omitted.source.currentSnapshotIds).toEqual(first.source.currentSnapshotIds);
    expect(omitted.job?.error?.message).toContain("previous-page-unconfirmed");
    state = "changed";
    const changed = await sync();
    const previous = first.snapshots.find(item => item.metadata.pageId === child.id)!;
    expect(changed.snapshots).toEqual([expect.objectContaining({ externalResourceId: previous.externalResourceId,externalRevision: "5" })]);
    expect(changed.snapshots[0]!.id).not.toBe(previous.id);
    expect(changed.source.currentSnapshotIds).not.toContain(previous.id);
    expect(await t.f.db.collection("knowledge_snapshots").findOne({ id: previous.id })).toMatchObject({ value: previous });
  } finally { await t.f.close(); }
},120_000);

it("M6.10e-R01 discards incompatible source progress and denies a revoked continuation", async () => {
  const t = await fixture();
  try {
    const { pin,host,api } = await confluenceKnowledgeEnrollment(t);
    confluenceFixture(t,undefined,9);
    const source = await host.create(pin.id);
    const p = { ...host.p,sourceId: source.id };
    const sync = async () => apiContract.syncSource.responses[200].parse((await host.call("syncSource",p,{})).body).data;
    expect(await sync()).toMatchObject({ outcome: "partial",job: null });
    const bindings = t.f.db.collection("source_bindings");
    const stored = (await bindings.findOne({ id: source.id }))!.confluenceCheckpoint;
    const signature = (stored.signature[0] === "A" ? "B" : "A") + stored.signature.slice(1);
    await bindings.updateOne({ id: source.id },{ $set: { "confluenceCheckpoint.signature": signature } });
    t.send.mockClear();
    await expect(host.call("syncSource",p,{})).rejects.toBeInstanceOf(PlatformNotFoundError);
    expect(t.send).not.toHaveBeenCalled();
    await bindings.updateOne({ id: source.id },{ $set: { confluenceCheckpoint: stored } });
    await expect(host.call("updateSource",p,{ type: "confluence",name: "Containing space",connectorId: pin.id,
      configuration: { pageUrl: null,space: space.id,pageId: null,includeChildren: false } })).rejects.toThrow();
    expect(await t.f.db.collection("source_bindings").findOne({ id: source.id })).toHaveProperty("confluenceCheckpoint");
    await host.call("updateSource",p,{ type: "confluence",name: "Edited source",connectorId: pin.id,configuration: source.configuration });
    expect(await t.f.db.collection("source_bindings").findOne({ id: source.id })).not.toHaveProperty("confluenceCheckpoint");
    const restarted = await sync();
    expect(restarted).toMatchObject({ outcome: "partial",snapshots: [],job: null,source: { currentSnapshotIds: [] } });
    await api.abandon(command(await api.status({ id: pin.id }),"revoke-source-continuation"));
    t.send.mockClear();
    await expect(host.call("syncSource",p,{})).rejects.toBeInstanceOf(PlatformNotFoundError);
    expect(t.send).not.toHaveBeenCalled();
    expect(await t.f.db.collection("knowledge_snapshots").countDocuments()).toBe(8);
    expect(await t.f.db.collection("knowledge_jobs").countDocuments()).toBe(0);
  } finally { await t.f.close(); }
},90_000);

it("M6.10e-R01 fences concurrent acquisitions at the exact source revision", async () => {
  const t = await fixture();
  try {
    const { pin,host,service } = await confluenceKnowledgeEnrollment(t);
    confluenceFixture(t,undefined,9);
    const source = await host.create(pin.id);
    const p = { ...host.p,sourceId: source.id }, entered = deferred<void>(), release = deferred<void>();
    const channel = service.knowledge!;
    let held = false;
    host.setChannel({ ...channel,async snapshot(...args) {
      const result = await channel.snapshot(...args);
      if (!held) { held = true; entered.resolve(); await release.promise; }
      return result;
    } });
    const settled = host.call("syncSource",p,{}).then(result => ({ result }),error => ({ error }));
    try {
      await Promise.race([entered.promise,settled.then(() => { throw Error("Acquisition settled before the held acknowledgement"); })]);
      const winner = apiContract.syncSource.responses[200].parse((await host.call("syncSource",p,{})).body).data;
      expect(winner.snapshots).toHaveLength(8);
      expect(winner.job).toBeNull();
    } finally { release.resolve(); }
    expect(await settled).toHaveProperty("error");
    const next = apiContract.syncSource.responses[200].parse((await host.call("syncSource",p,{})).body).data;
    expect(next.snapshots).toHaveLength(2);
    expect(next.source.currentSnapshotIds).toHaveLength(10);
    expect(await t.f.db.collection("knowledge_snapshots").countDocuments()).toBe(10);
    expect(await t.f.db.collection("knowledge_jobs").countDocuments()).toBe(1);
  } finally { await t.f.close(); }
},90_000);

it("M6.10e commits signed Confluence snapshots through ordinary Knowledge sync and retains membership after a concealed page denial", async () => {
  const t = await fixture();
  try {
    await t.f.db.collection("iam_workspaces").updateOne({ id: t.f.actor.workspaceId },{ $set: { type: "knowledge" } });
    const { operations,service,verified } = await operationalEnrollment(t,"confluence-trees-v1",{
      currentApplication: confluenceApplication(t.f.database)
    });
    const pin = await operations.activate(command(verified,"activate"));
    let state: "current" | "restricted" = "current";
    const { child } = confluenceFixture(t,() => state);
    const { call,workspaceId } = confluenceKnowledgeFixture(t,service.knowledge!);
    const created = await call("createSource",{ id: workspaceId },{
      type: "confluence",name: "Fixture source",connectorId: pin.id,
      configuration: { pageUrl: null,space: null,pageId: page.id,includeChildren: true }
    });
    const source = apiContract.createSource.responses[201].parse(created.body).data;
    const params = { id: workspaceId,sourceId: source.id };
    const first = apiContract.syncSource.responses[200].parse((await call("syncSource",params,{})).body).data;
    expect(first.snapshots).toHaveLength(2);
    expect(first.snapshots.find(item => item.metadata.pageId === child.id)).toMatchObject({
      externalRevision: "4",contentHash: await sha256("Confluence fixture evidence"),
      metadata: { cloudId,spaceId: space.id,rootId: page.id,provider: "atlassian-confluence",normalizationVersion: "1" }
    });
    expect(first.job).toMatchObject({ status: "queued" });
    const ingest = await call("runIngestionJob",{ id: workspaceId,jobId: first.job!.id },{});
    expect(ingest.status).toBe(200);
    expect(await t.f.db.collection("knowledge_jobs").findOne({ id: first.job!.id })).toMatchObject({ value: { status: "completed" } });
    expect(await t.f.db.collection("knowledge_publications").countDocuments()).toBe(0);
    const search = await call("searchKnowledge",{ id: workspaceId },{ query: "Confluence fixture evidence" });
    expect(apiContract.searchKnowledge.responses[200].parse(search.body).data).toEqual([]);
    const unchanged = apiContract.syncSource.responses[200].parse((await call("syncSource",params,{})).body).data;
    expect(unchanged.snapshots).toHaveLength(0);
    expect(unchanged.source.currentSnapshotIds).toEqual(first.source.currentSnapshotIds);
    state = "restricted";
    const partial = apiContract.syncSource.responses[200].parse((await call("syncSource",params,{})).body).data;
    expect(partial.source.currentSnapshotIds).toEqual(first.source.currentSnapshotIds);
    expect(partial.source.lastSuccessfulSyncAt).toBe(first.source.lastSuccessfulSyncAt);
    expect(partial.job).toMatchObject({ status: "failed" });
    expect(await t.f.db.collection("knowledge_snapshots").countDocuments()).toBe(2);
  } finally { await t.f.close(); }
},60_000);

async function protectedConfluenceProposal(t: TestFixture) {
  const { pin,host,service,api } = await confluenceKnowledgeEnrollment(t,"page");
  confluenceFixture(t);
  const { p,call } = host;
  const other = { sessionToken: confluenceProofHash("synthetic-reviewer-session"),
    csrfToken: confluenceProofHash("synthetic-reviewer-csrf") };
  await t.f.db.collection("iam_sessions").updateOne({ id: t.f.second.sessionId },{ $set: {
    secretHash: confluenceProofHash(other.sessionToken),csrfSecretHash: confluenceProofHash(other.csrfToken)
  } });
  const source = await host.create(pin.id,false);
  const sp = { ...p,sourceId: source.id };
  await expect(call("syncSource",sp,{},other)).rejects.toBeInstanceOf(PlatformNotFoundError);
  const sync = apiContract.syncSource.responses[200].parse((await call("syncSource",sp,{})).body).data;
  expect(sync.source.currentSnapshotIds).toEqual(sync.snapshots.map(item => item.id));
  const snapshot = sync.snapshots[0]!;
  expect(snapshot).toMatchObject({ sourceId: source.id,externalRevision: "4",contentHash: await sha256("Confluence fixture evidence"),
    metadata: { cloudId,spaceId: space.id,pageId: page.id,rootId: "",provider: "atlassian-confluence" } });
  const stored = await t.f.db.collection("knowledge_snapshots").findOne({ id: snapshot.id });
  expect(stored).toMatchObject({ confluenceAcquisition: { signature: expect.any(String),sourceRevision: 1 },
    bindingVersion: 1 });
  const job = { ...p,jobId: sync.job!.id };
  await call("runIngestionJob",job,{});
  const session = apiContract.createRefinementSession.responses[201].parse((await call("createRefinementSession",p,{
    ingestionJobId: job.jobId,title: "Confluence evidence",objective: "Preserve the source evidence"
  })).body).data;
  expect(session.evidence).toEqual(expect.arrayContaining([expect.objectContaining({
    type: "source",sourceSnapshotId: snapshot.id,sourceLocator: snapshot.sourceLocator,sourceRevision: "4"
  })]));
  const rp = { ...p,sessionId: session.session.id };
  const answered = apiContract.answerRefinementQuestion.responses[200].parse((await call("answerRefinementQuestion",rp,{
    expectedVersion: session.version,questionId: session.session.questions[0]!.id,text: "The reviewed fixture describes Confluence evidence."
  })).body).data;
  const draft = apiContract.generateRefinementDraft.responses[200].parse((await call("generateRefinementDraft",rp,{
    expectedVersion: answered.version
  })).body).data;
  const reviewed = apiContract.reviewRefinementDraft.responses[200].parse((await call("reviewRefinementDraft",rp,{
    expectedVersion: draft.version
  })).body).data;
  const collection = apiContract.createCollection.responses[201].parse((await call("createCollection",p,{
    name: "Controlled Confluence",description: "",tags: []
  })).body).data;
  const document = apiContract.convertRefinementSession.responses[201].parse((await call("convertRefinementSession",rp,{
    collectionId: collection.id,title: "Confluence evidence",slug: "confluence-evidence",description: "",tags: [],
    changeSummary: "Protected source evidence",expectedVersion: reviewed.version
  })).body).data;
  const dp = { ...p,documentId: document.id };
  const revisions = apiContract.listDocumentRevisions.responses[200].parse((await call("listDocumentRevisions",dp)).body).data;
  expect(revisions).toEqual([expect.objectContaining({ id: document.currentDraftRevisionId,
    provenance: expect.arrayContaining([{ type: "source",referenceId: snapshot.id }]) })]);
  const review = apiContract.submitPublicationReview.responses[201].parse((await call("submitPublicationReview",dp,{
    expectedRevisionId: document.currentDraftRevisionId
  })).body).data;
  expect(review.authorId).toBe(t.f.actor.principalId);
  return { pin,host,service,api,other,sp,snapshot,stored,job,collection,document,dp,revisions,review };
}

function confluenceReviewEntitlement(t: TestFixture, proposal: Awaited<ReturnType<typeof protectedConfluenceProposal>>) {
  const { pin,host,snapshot,stored,job,collection,document,dp } = proposal;
  const { organisationId,workspaceId } = t.f.actor;
  const scope = { organisationId,workspaceId };
  const reviewerId = t.f.second.principalId;
  const proofRows = t.f.db.collection("synthetic_confluence_review_entitlements");
  host.setEntitlements(async (tx, query) => {
    const evidence = await tx.collection("synthetic_confluence_review_entitlements").updateAndRead(
      { ...query, active: true }, { $inc: { fence: 1 } });
    return evidence ? { id: evidence.id, version: evidence.version, validUntil: evidence.validUntil } : null;
  });
  const bind = async (review: typeof proposal.review) => {
    const revisions = apiContract.listDocumentRevisions.responses[200].parse(
      (await host.call("listDocumentRevisions", dp)).body).data;
    const revision = revisions.find(item => item.id === review.revisionId)!;
    const origin = await t.f.db.collection("knowledge_jobs").findOne({ id: job.jobId });
    await proofRows.updateOne({ id: "provider-content-entitlement" }, {
      $set: { ...scope, reviewId: review.id, reviewerId, purpose: "publication-review", active: true,
        validUntil: t.testClock.now().getTime() + 600_000,
        binding: fingerprint([scope, review.id, document.id, collection.id, document.refinerySource, job.jobId,
          origin!.bindingVersion, revision.id, review.authorId, revision.contentHash, pin.id,
          [[snapshot.id, stored!.bindingVersion, snapshot.externalRevision, snapshot.contentHash, stored!.confluenceAcquisition.signature]]]) },
      $inc: { version: 1 }, $setOnInsert: { fence: 0 }
    }, { upsert: true });
  };
  const authorize = async (review: typeof proposal.review) => {
    await bind(review);
    return apiContract.authorizePublicationReviewer.responses[200].parse(
      (await host.call("authorizePublicationReviewer", { ...host.p, reviewId: review.id }, {
        expectedVersion: review.version, reviewerId, expiresAt: new Date(t.testClock.now().getTime() + 60_000).toISOString()
      })).body).data;
  };
  return { bind,authorize,proofRows };
}

async function atKnowledgeBoundary(t: TestFixture, operation: string, changeAuthority: () => Promise<unknown>,
  verify: () => Promise<void>) {
  const transaction = t.f.runtime.transaction.bind(t.f.runtime);
  let reached = false;
  const hook = vi.spyOn(t.f.runtime, "transaction").mockImplementation(async (...args) => {
    if (!reached && args[0] === operation) {
      reached = true;
      await changeAuthority();
    }
    return transaction(...args);
  });
  try {
    await verify();
    expect(reached).toBe(true);
  } finally { hook.mockRestore(); }
}

it("M6.10e-R02 resolves the independent reviewer authority conflict through exact entitled review and canonical publication", async () => {
  const t = await fixture();
  try {
    const proposal = await protectedConfluenceProposal(t);
    const { pin,host,service,other,sp,snapshot,document,dp,revisions,review } = proposal;
    const { p,call } = host;
    const reviewParams = { ...p,reviewId: review.id }, version = { expectedVersion: review.version };
    await expect(call("approvePublicationReview",reviewParams,version)).rejects.toThrow("An independent reviewer is required");
    await expect(call("approvePublicationReview",reviewParams,version,other)).rejects.toBeInstanceOf(PlatformNotFoundError);
    await expect(call("publishReview",reviewParams,version,other)).rejects.toBeInstanceOf(PlatformNotFoundError);
    await expect(call("publishReview",reviewParams,version)).rejects.toBeInstanceOf(PlatformConflictError);
    const search = { query: "Confluence fixture evidence",strategy: "lexical" };
    const unpublished = await call("searchKnowledge",p,search);
    expect(apiContract.searchKnowledge.responses[200].parse(unpublished.body).data).toEqual([]);
    await expect(call("searchKnowledge",p,search,other)).rejects.toBeInstanceOf(PlatformNotFoundError);
    await expect(call("searchKnowledge",{ id: "another-workspace" },search)).rejects.toBeInstanceOf(AuthorisationDeniedError);
    expect(await t.f.db.collection("knowledge_approvals").countDocuments()).toBe(0);
    expect(await t.f.db.collection("knowledge_publications").countDocuments()).toBe(0);

    const scope = { organisationId: t.f.actor.organisationId, workspaceId: t.f.actor.workspaceId };
    const reviewerId = t.f.second.principalId;
    const expires = () => new Date(t.testClock.now().getTime() + 60_000).toISOString();
    const assign = async (expectedVersion: number, expiresAt = expires()) => apiContract.authorizePublicationReviewer.responses[200].parse(
      (await call("authorizePublicationReviewer", reviewParams, { expectedVersion, reviewerId, expiresAt })).body).data;
    const queue = async (credentials = t.proof) => apiContract.listPublicationReviews.responses[200].parse(
      (await call("listPublicationReviews", p, undefined, credentials)).body).data;
    const view = () => call("getProtectedPublicationProjection", reviewParams, undefined, other);
    const approve = async (expectedVersion: number) => apiContract.approvePublicationReview.responses[200].parse(
      (await call("approvePublicationReview", reviewParams, { expectedVersion }, other)).body).data;
    const revoke = async (expectedVersion: number) => apiContract.revokePublicationReviewer.responses[200].parse(
      (await call("revokePublicationReviewer", reviewParams, { expectedVersion })).body).data;
    const docs = t.f.db.collection("knowledge_documents");
    const now = () => t.testClock.now().getTime();
    const { bind,proofRows } = confluenceReviewEntitlement(t,proposal);
    await bind(review);

    await proofRows.updateOne({ id: "provider-content-entitlement" }, { $set: { active: false } });
    await expect(assign(review.version)).rejects.toThrow("entitlement is unavailable");
    await expect(view()).rejects.toBeInstanceOf(PlatformNotFoundError);
    expect(await queue(other)).toEqual([]);
    await proofRows.updateOne({ id: "provider-content-entitlement" }, { $set: { active: true } });
    await expect(call("authorizePublicationReviewer", reviewParams, { ...version, reviewerId, expiresAt: expires() }, other))
      .rejects.toBeInstanceOf(PlatformNotFoundError);
    await expect(call("authorizePublicationReviewer", reviewParams, { ...version, reviewerId: review.authorId, expiresAt: expires() }))
      .rejects.toThrow("cannot be assigned");
    const short = await assign(review.version, new Date(now() + 500).toISOString());
    t.advance(500);
    await expect(view()).rejects.toBeInstanceOf(PlatformNotFoundError);
    await expect(approve(short.version)).rejects.toBeInstanceOf(PlatformNotFoundError);
    expect((await queue())[0]?.protectedReview?.status).toBe("expired");

    const active = await assign(short.version);
    await t.f.runtime.transaction("fixture-deny-protected-review", async tx => {
      const iam = new IamState(tx, scope.organisationId);
      await iam.insert("iam_grants", { ...scope, schemaVersion: 1, id: "review-connector-deny", value: {
        id: "review-connector-deny", workspaceId: p.id, subjectType: "user", subjectId: reviewerId,
        resourceType: "connector", resourceId: pin.id, actions: ["connector:read"], effect: "deny",
        createdBy: review.authorId, createdAt: t.testClock.now().toISOString(), expiresAt: null } });
      await iam.fence(await iam.revision(), true);
    });
    await expect(view()).rejects.toBeInstanceOf(PlatformNotFoundError);
    await t.f.runtime.transaction("fixture-clear-protected-review-deny", async tx => {
      const iam = new IamState(tx, scope.organisationId);
      await tx.collection("iam_grants").deleteOne({ ...scope, id: "review-connector-deny" });
      await iam.fence(await iam.revision(), true);
    });
    const projection = apiContract.getProtectedPublicationProjection.responses[200].parse((await view()).body).data;
    expect(projection).toMatchObject({ markdown: revisions[0]!.markdown, review: { id: review.id, revisionId: review.revisionId } });
    expect(await queue(other)).toMatchObject([{ id: review.id, protectedReview: { reviewerId, status: "active", canReview: true } }]);
    await expect(call("getProtectedPublicationProjection", { ...reviewParams, id: "another-workspace" }, undefined, other))
      .rejects.toMatchObject({ code: "not_found" });
    await expect(call("getDocument", dp, undefined, other)).rejects.toBeInstanceOf(PlatformNotFoundError);
    await expect(call("listSourceSnapshots", sp, undefined, other)).rejects.toBeInstanceOf(PlatformNotFoundError);
    await expect(call("syncSource", sp, {}, other)).rejects.toBeInstanceOf(PlatformNotFoundError);
    const reviewerAuthority = await service.authenticate(scope.organisationId, scope.workspaceId, other);
    const providerRequests = t.send.mock.calls.length;
    await expect(reviewerAuthority.operational!.binding({ id: pin.id })).rejects.toMatchObject({ code: "not_found" });
    expect(t.send.mock.calls).toHaveLength(providerRequests);

    await t.f.db.collection("knowledge_snapshots").updateOne({ id: snapshot.id }, { $set: { "value.content": "Mismatched evidence" } });
    await expect(view()).rejects.toBeInstanceOf(PlatformNotFoundError);
    await t.f.db.collection("knowledge_snapshots").updateOne({ id: snapshot.id }, { $set: { "value.content": snapshot.content } });

    // Both mutations use the same immutable proposal and expected version. Exactly one can commit.
    const [racingApproval, racingRevocation] = await Promise.allSettled([approve(active.version), revoke(active.version)]);
    expect([racingApproval, racingRevocation].filter(result => result.status === "fulfilled")).toHaveLength(1);
    let revoked;
    if (racingApproval.status === "fulfilled") {
      revoked = await revoke(racingApproval.value.version);
      await expect(call("publishReview", reviewParams, { expectedVersion: revoked.version })).rejects.toThrow("returned to awaiting review");
      revoked = (await queue())[0]!;
    } else {
      if (racingRevocation.status !== "fulfilled") throw racingRevocation.reason;
      revoked = racingRevocation.value;
    }
    await expect(view()).rejects.toBeInstanceOf(PlatformNotFoundError);
    expect(await t.f.db.collection("knowledge_approvals").countDocuments({ invalidatedAt: null })).toBe(0);

    const transaction = t.f.runtime.transaction.bind(t.f.runtime);
    let lostAcknowledgement = false;
    const lost = vi.spyOn(t.f.runtime, "transaction").mockImplementation(async (...args) => {
      const result = await transaction(...args);
      if (args[0] === "knowledge-confluence-publication-review-authorization" && !lostAcknowledgement) {
        lostAcknowledgement = true;
        throw new PersistenceError("unknown_outcome");
      }
      return result;
    });
    let current = await assign(revoked.version).finally(() => lost.mockRestore());
    expect(lostAcknowledgement).toBe(true);
    expect(current.version).toBe(revoked.version + 1);
    await expect(assign(revoked.version)).rejects.toThrow("Review or draft changed");
    let accepted = await approve(current.version);
    await expect(call("publishReview", reviewParams, { expectedVersion: accepted.version }, other)).rejects.toBeInstanceOf(PlatformNotFoundError);
    const withdrawn = await revoke(accepted.version);
    await expect(call("publishReview", reviewParams, { expectedVersion: withdrawn.version })).rejects.toThrow("returned to awaiting review");
    current = (await queue())[0]!;
    expect(current).toMatchObject({ status: "awaiting-review", approvals: expect.arrayContaining([{ ...accepted.approvals.at(-1), invalidatedAt: expect.any(String) }]) });
    current = await assign(current.version);
    accepted = await approve(current.version);
    await proofRows.updateOne({ id: "provider-content-entitlement" }, { $set: { active: false } });
    await expect(view()).rejects.toBeInstanceOf(PlatformNotFoundError);
    await expect(call("publishReview", reviewParams, { expectedVersion: accepted.version })).rejects.toThrow("returned to awaiting review");
    current = (await queue())[0]!;
    await proofRows.updateOne({ id: "provider-content-entitlement" }, { $set: { active: true }, $inc: { version: 1 } });
    await expect(view()).rejects.toBeInstanceOf(PlatformNotFoundError);
    current = await revoke(current.version);
    current = await assign(current.version);
    accepted = await approve(current.version);
    host.setIndexFailure(true);
    const published = apiContract.publishReview.responses[200].parse((await call("publishReview", reviewParams,
      { expectedVersion: accepted.version })).body).data;
    expect(published.status).toBe("published");
    expect(await docs.findOne({ id: document.id })).toMatchObject({ value: { searchableRevisionId: null } });
    expect(apiContract.searchKnowledge.responses[200].parse((await call("searchKnowledge", p, search)).body).data).toEqual([]);
    const history = apiContract.listDocumentPublications.responses[200].parse((await call("listDocumentPublications", dp)).body).data;
    expect(history).toMatchObject([{ revisionId: review.revisionId, indexingStatus: "failed" }]);
    const index = { ...dp, publicationId: history[0]!.id };
    await expect(call("retryPublicationIndexing", index, {}, other)).rejects.toBeInstanceOf(PlatformNotFoundError);
    host.setIndexFailure(false);
    expect(apiContract.retryPublicationIndexing.responses[200].parse((await call("retryPublicationIndexing", index, {})).body).data)
      .toMatchObject({ indexingStatus: "indexed" });
    expect(await docs.findOne({ id: document.id })).toMatchObject({ value: { searchableRevisionId: review.revisionId } });
    const results = apiContract.searchKnowledge.responses[200].parse((await call("searchKnowledge", p, search)).body).data;
    const citation = results.map(item => item.citation).find(item => item.provenance.some(entry => entry.referenceId === snapshot.id));
    expect(citation).toBeDefined();
    const cp = { ...dp, revisionId: review.revisionId, chunkId: citation!.chunkId };
    const exact = apiContract.getCitation.responses[200].parse((await call("getCitation", cp)).body).data;
    expect(exact).toEqual(citation);
    expect(exact.provenance).toContainEqual({ type: "source", referenceId: snapshot.id });
    expect(snapshot.sourceLocator).toBe(`confluence:${cloudId}:page:${page.id}`);
    await expect(call("searchKnowledge", p, search, other)).rejects.toBeInstanceOf(PlatformNotFoundError);
    await expect(call("getCitation", cp, undefined, other)).rejects.toBeInstanceOf(PlatformNotFoundError);
    await expect(view()).rejects.toBeInstanceOf(PlatformNotFoundError);
    const nextDraft = apiContract.saveDocument.responses[200].parse((await call("saveDocument", dp, {
      title: document.title, slug: document.slug, description: document.description, tags: document.tags,
      expectedRevisionId: review.revisionId, markdown: revisions[0]!.markdown + "\n\nNew information",
      changeSummary: "Updated immutable content"
    })).body).data;
    const replacement = apiContract.submitPublicationReview.responses[201].parse((await call("submitPublicationReview", dp, {
      expectedRevisionId: nextDraft.currentDraftRevisionId
    })).body).data;
    const nextReview = { ...p, reviewId: replacement.id };
    await expect(call("getProtectedPublicationProjection", nextReview, undefined, other)).rejects.toBeInstanceOf(PlatformNotFoundError);
    await expect(call("authorizePublicationReviewer", nextReview, { reviewerId, expectedVersion: replacement.version, expiresAt: expires() }))
      .rejects.toThrow("entitlement is unavailable");
    await bind(replacement);
    const replacementAssigned = apiContract.authorizePublicationReviewer.responses[200].parse((await call("authorizePublicationReviewer",
      nextReview, { reviewerId, expectedVersion: replacement.version, expiresAt: expires() })).body).data;
    const rejection = apiContract.requestPublicationChanges.responses[200].parse((await call("requestPublicationChanges", nextReview,
      { expectedVersion: replacementAssigned.version, message: "Review the added information." }, other)).body).data;
    expect(rejection).toMatchObject({ status: "changes-requested", changeRequest: { requestedBy: reviewerId } });
    await expect(call("publishReview", nextReview, { expectedVersion: rejection.version })).rejects.toThrow("Revision is not approved");
    expect(apiContract.getCitation.responses[200].parse((await call("getCitation", cp)).body).data).toEqual(exact);
    await t.f.runtime.transaction("fixture-withdraw-consumer", async tx => {
      const iam = new IamState(tx, scope.organisationId);
      await tx.collection("iam_memberships").updateOne({ ...scope, userId: review.authorId }, { $set: { status: "removed" } });
      await iam.fence(await iam.revision(), true);
    });
    await expect(call("getCitation", cp)).rejects.toBeInstanceOf(PlatformNotFoundError);
    expect(await t.f.db.collection("knowledge_snapshots").countDocuments({ id: snapshot.id })).toBe(1);
  } finally { await t.f.close(); }
},300_000);

it.each(["projection", "queue", "decision"] as const)(
  "M6.10e-R02-R01 withholds the protected review %s when entitlement is withdrawn before disclosure", async surface => {
    const t = await fixture();
    try {
      const proposal = await protectedConfluenceProposal(t);
      const { review,host,other } = proposal;
      const { authorize,proofRows } = confluenceReviewEntitlement(t,proposal);
      const assigned = await authorize(review);
      const { p,call } = host, params = { ...p,reviewId: review.id };
      const projection = () => call("getProtectedPublicationProjection",params,undefined,other);
      expect((await projection()).status).toBe(200);
      const request = surface === "projection" ? projection : surface === "queue"
        ? () => call("listPublicationReviews",p,undefined,other)
        : () => call("approvePublicationReview",params,{ expectedVersion: assigned.version },other);
      await atKnowledgeBoundary(t,"knowledge-disclosure",
        () => proofRows.updateOne({ id: "provider-content-entitlement" },{ $set: { active: false }, $inc: { version: 1 } }),
        async () => { await expect(request()).rejects.toBeInstanceOf(PlatformNotFoundError); });
      expect((await t.f.db.collection("iam_memberships").findOne({ userId: t.f.second.principalId }))?.status).toBe("active");
      if (surface === "decision") {
        // The response is withheld independently of the authorized decision committed earlier.
        expect(await t.f.db.collection("knowledge_approvals").countDocuments({ reviewId: review.id })).toBe(1);
      }
    } finally { await t.f.close(); }
  },120_000
);

it.each([
  { boundary: "knowledge-index-stage", label: "staging a retry", status: "failed" },
  { boundary: "knowledge-index-activate", label: "activating a retry", status: "indexing" },
  { boundary: "knowledge-disclosure", label: "disclosing a retained citation", status: "indexed" }
] as const)("M6.10e-R02-R01 enforces origin withdrawal while $label", async ({ boundary,status }) => {
  const t = await fixture();
  try {
    const proposal = await protectedConfluenceProposal(t);
    const { api,pin,host,other,review,document,dp,revisions,snapshot } = proposal;
    const { authorize } = confluenceReviewEntitlement(t,proposal);
    const { p,call } = host;
    const publish = async (candidate: typeof review) => {
      const assigned = await authorize(candidate);
      const params = { ...p,reviewId: candidate.id };
      const approved = apiContract.approvePublicationReview.responses[200].parse(
        (await call("approvePublicationReview",params,{ expectedVersion: assigned.version },other)).body).data;
      expect((await call("publishReview",params,{ expectedVersion: approved.version })).status).toBe(200);
    };
    const search = { query: "Confluence fixture evidence",strategy: "lexical" };
    const results = async () => apiContract.searchKnowledge.responses[200].parse((await call("searchKnowledge",p,search)).body).data;
    const citation = (params: { id: string; documentId: string; revisionId: string; chunkId: string }) => call("getCitation",params);
    await publish(review);
    const first = (await results()).find(item => item.citation.provenance.some(entry => entry.referenceId === snapshot.id))!.citation;
    const firstCitation = { ...dp,revisionId: first.revisionId,chunkId: first.chunkId };

    const draft = apiContract.saveDocument.responses[200].parse((await call("saveDocument",dp,{
      title: document.title,slug: document.slug,description: document.description,tags: document.tags,
      expectedRevisionId: review.revisionId,markdown: revisions[0]!.markdown + "\n\nAdditional Confluence information",
      changeSummary: "Update the indexed revision"
    })).body).data;
    const replacement = apiContract.submitPublicationReview.responses[201].parse(
      (await call("submitPublicationReview",dp,{ expectedRevisionId: draft.currentDraftRevisionId })).body).data;
    host.setIndexFailure(true);
    await publish(replacement);
    expect((await results()).map(item => item.citation.revisionId)).toContain(review.revisionId);
    expect((await citation(firstCitation)).status).toBe(200);
    const publications = apiContract.listDocumentPublications.responses[200].parse((await call("listDocumentPublications",dp)).body).data;
    const index = publications.find(item => item.revisionId === replacement.revisionId)!;
    expect(index.indexingStatus).toBe("failed");
    const retry = () => call("retryPublicationIndexing",{ ...dp,publicationId: index.id },{});
    host.setIndexFailure(false);

    const retireOrigin = async () => {
      const current = await api.status({ id: pin.id });
      const abandoned = await api.abandon(command(current,"withdraw-index-origin"));
      expect(abandoned.accessRevision).toBeGreaterThan(current.accessRevision);
    };
    if (boundary === "knowledge-disclosure") {
      expect((await retry()).status).toBe(200);
      const active = (await results()).find(item => item.citation.revisionId === replacement.revisionId)!.citation;
      const activeCitation = { ...dp,revisionId: active.revisionId,chunkId: active.chunkId };
      expect((await citation(firstCitation)).status).toBe(200);
      expect((await citation(activeCitation)).status).toBe(200);
      await atKnowledgeBoundary(t,boundary,retireOrigin,
        async () => { await expect(citation(firstCitation)).rejects.toBeInstanceOf(PlatformNotFoundError); });
      await expect(citation(activeCitation)).rejects.toBeInstanceOf(PlatformNotFoundError);
    } else {
      await atKnowledgeBoundary(t,boundary,retireOrigin,
        async () => { await expect(retry()).rejects.toMatchObject({ code: "not_found" }); });
      expect(await t.f.db.collection("knowledge_documents").findOne({ id: document.id }))
        .toMatchObject({ value: { searchableRevisionId: review.revisionId } });
      expect(await t.f.db.collection("knowledge_generations").countDocuments({ publicationId: index.id,status: "active" })).toBe(0);
      await expect(retry()).rejects.toBeInstanceOf(PlatformNotFoundError);
    }
    expect(await t.f.db.collection("knowledge_publications").findOne({ id: index.id }))
      .toMatchObject({ value: { indexingStatus: status } });
    expect((await t.f.db.collection("iam_memberships").findOne({ userId: t.f.actor.principalId }))?.status).toBe("active");
    await expect(results()).rejects.toBeInstanceOf(PlatformNotFoundError);
    await expect(citation(firstCitation)).rejects.toBeInstanceOf(PlatformNotFoundError);
    expect(await t.f.db.collection("knowledge_snapshots").countDocuments({ id: snapshot.id })).toBe(1);
  } finally { await t.f.close(); }
},180_000);

it("M6.10e-R01 preserves exact Confluence snapshot provenance and withholds tampered or locally revoked history", async () => {
  const t = await fixture();
  try {
    const { api,pin,host } = await confluenceKnowledgeEnrollment(t,"page");
    confluenceFixture(t);
    const source = await host.create(pin.id,false);
    const p = { ...host.p,sourceId: source.id };
    const synced = apiContract.syncSource.responses[200].parse((await host.call("syncSource",p,{})).body).data;
    const original = synced.snapshots[0]!;
    const list = async () => apiContract.listSourceSnapshots.responses[200].parse((await host.call("listSourceSnapshots",p)).body).data;
    const snapshots = t.f.db.collection("knowledge_snapshots");
    const stored = (await snapshots.findOne({ id: original.id }))!;
    expect(await list()).toEqual([original]);

    await host.call("updateSource",p,{ type: "confluence",name: "Changed source revision",connectorId: pin.id,
      configuration: source.configuration });
    expect(await list()).toEqual([original]);
    const binding = t.f.db.collection("source_bindings");
    const current = (await binding.findOne({ id: source.id }))!;
    // A newer incompatible selection must not make earlier evidence visible through it.
    await binding.updateOne({ id: source.id },{ $set: { "value.configuration.pageId": "outside-selection" } });
    await expect(list()).rejects.toBeInstanceOf(PlatformNotFoundError);
    const note = apiContract.createQuickNote.responses[201].parse((await host.call("createQuickNote",host.p,{
      title: "Legacy source comparison",content: "Synthetic note",tags: []
    })).body).data;
    // Model a later stored source shape. The public update path prohibits changing the source type.
    await binding.updateOne({ id: source.id },{ $set: { value: { ...current.value,type: "quick-notes",connectorId: null,
      configuration: { noteIds: [note.id] } } } });
    expect(await list()).toEqual([original]);
    await binding.updateOne({ id: source.id },{ $set: { value: current.value } });

    for (const tamper of [
      { "confluenceAcquisition.signature": (stored.confluenceAcquisition.signature[0] === "A" ? "B" : "A") + stored.confluenceAcquisition.signature.slice(1) },
      { bindingVersion: stored.bindingVersion + 1 },
      { "value.content": "A different body" },
      { "value.metadata.pageId": "another-page" }
    ]) {
      await snapshots.updateOne({ id: original.id },{ $set: tamper });
      try { expect(await list()).toEqual([]); }
      finally { await snapshots.replaceOne({ id: original.id },stored); }
    }
    const members = t.f.db.collection("iam_memberships"), member = { userId: t.f.actor.principalId };
    await members.updateOne(member,{ $set: { status: "removed" } });
    await expect(list()).rejects.toBeInstanceOf(PlatformNotFoundError);
    await members.updateOne(member,{ $set: { status: "active" } });
    expect(await list()).toEqual([original]);
    await api.abandon(command(await api.status({ id: pin.id }),"revoke-retained-source"));
    await expect(list()).rejects.toBeInstanceOf(PlatformNotFoundError);
    expect(await snapshots.findOne({ id: original.id })).toEqual(stored);
  } finally { await t.f.close(); }
},90_000);
