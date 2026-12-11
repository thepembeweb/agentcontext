import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthenticationService, ConnectorGovernance, PlatformConflictError } from "@agentcontext/application";
import { InMemoryToolPolicies } from "@agentcontext/adapters-mock";
import { InMemoryExecutionRepository } from "@agentcontext/adapters-mock/execution";
import { setupServer } from "msw/node";
import { apiContract, ApiError } from "@agentcontext/contracts";
import { createContractHandler, createMockHandlers } from "@agentcontext/mock-handlers";
import { demoPassword } from "@agentcontext/demo-runtime";
import { operationWorkspaceScope } from "@agentcontext/transport";
import { buildServer } from "./server";

type Operation = keyof typeof apiContract;
interface RequestOptions {
  templateId?: string;
  artifactId?: string;
  version?: string;
  approvalId?: string;
  triggerId?: string;
  taskId?: string;
  notificationId?: string;
  conversationId?: string;
  operationId?: string;
  id?: string;
  policyId?: string;
  agentId?: string;
  memberId?: string;
  grantId?: string;
  collectionId?: string;
  documentId?: string;
  noteId?: string;
  planId?: string;
  connectorId?: string;
  sourceId?: string;
  jobId?: string;
  sessionId?: string;
  reviewId?: string;
  publicationId?: string;
  datasetId?: string;
  executionId?: string;
  revisionId?: string;
  chunkId?: string;
  query?: string;
  principal?: string;
  body?: string;
  useCurrentControlPin?: boolean;
  contentType?: string;
  cookie?: string;
  csrf?: string;
  origin?: string;
}
interface HttpResult { status: number; body: unknown; cookies: string[] }
type Send = (operation: Operation, options?: RequestOptions) => Promise<HttpResult>;
const owner = "owner";

describe("runtime operation scopes", () => {
  it("scopes only explicitly safe resource operations to their workspace", () => {
    expect(operationWorkspaceScope("listQuickNotes", { id: "workspace-a" })).toBe("workspace-a");
    expect(operationWorkspaceScope("getCitation", { id: "workspace-c" })).toBe("workspace-c");
    expect(operationWorkspaceScope("saveDocument", { id: "workspace-b", documentId: "document" })).toBe("workspace-b");
    expect(operationWorkspaceScope("listEvaluationDatasetVersions", { id: "workspace-d", datasetId: "dataset" }))
      .toBe("workspace-d");
    expect(operationWorkspaceScope("updateEvaluationDataset", { id: "workspace-e", datasetId: "dataset" }))
      .toBe("workspace-e");
    expect(operationWorkspaceScope("listAgents", { id: "workspace-a" })).toBe("workspace-a");
    for (const operation of ["resetDemo", "loadDemoScenario", "revokeUserSessions", "createResourceGrant", "removeMember"] as const) {
      expect(operationWorkspaceScope(operation, { id: "workspace-a" })).toBeUndefined();
    }
    expect(operationWorkspaceScope("listQuickNotes", {})).toBeUndefined();
  });
});

describe("MSW contract handler factory", () => {
  it.each(["GET", "POST", "PUT", "PATCH", "DELETE"])("preserves %s requests", async (method) => {
    const handler = createContractHandler({ method, path: "/test/:id" }, async (request) => ({
      status: 200,
      body: { params: request.params, query: request.query, body: request.body ?? null }
    }));
    const server = setupServer(handler);
    server.listen({ onUnhandledRequest: "error" });
    try {
      const response = await fetch("http://agentcontext.test/test/item?tag=one&tag=two", {
        method,
        ...(method === "GET" ? {} : { body: "{\"value\":1}" })
      });
      expect(await response.json()).toEqual({
        params: { id: "item" },
        query: { tag: ["one", "two"] },
        body: method === "GET" ? null : "{\"value\":1}"
      });
    } finally {
      server.close();
    }
  });

  it("rejects unsupported methods", () => {
    expect(() => createContractHandler({ method: "HEAD", path: "/test" }, async () => ({ status: 200, body: null })))
      .toThrow("Unsupported HTTP method: HEAD");
  });
});

function url(operation: Operation, id = "workspace-platform", agentId = "agent-lambda-investigator",
  memberId = "membership-workspace-platform-daniel", grantId = "grant-taylor-deny", query = "",
  collectionId = "collection-checkout", documentId = "document-checkout-architecture", noteId = "note-checkout-retries",
  connectorId = "connector", sourceId = "source", jobId = "job", sessionId = "refinement", reviewId = "review",
  publicationId = "publication", revisionId = "revision", chunkId = "chunk", datasetId = "dataset", executionId = "execution", policyId = "policy") {
  return apiContract[operation].path.replace(":id", encodeURIComponent(id)).replace(":agentId", encodeURIComponent(agentId))
    .replace(":policyId", encodeURIComponent(policyId)).replace(":memberId", encodeURIComponent(memberId)).replace(":grantId", encodeURIComponent(grantId))
    .replace(":collectionId", encodeURIComponent(collectionId)).replace(":documentId", encodeURIComponent(documentId))
    .replace(":noteId", encodeURIComponent(noteId)).replace(":connectorId", encodeURIComponent(connectorId))
    .replace(":sourceId", encodeURIComponent(sourceId)).replace(":jobId", encodeURIComponent(jobId))
    .replace(":sessionId", encodeURIComponent(sessionId)).replace(":reviewId", encodeURIComponent(reviewId))
    .replace(":publicationId", encodeURIComponent(publicationId)).replace(":revisionId", encodeURIComponent(revisionId))
    .replace(":executionId", encodeURIComponent(executionId)).replace(":evaluationId", encodeURIComponent(executionId)).replace(":candidateId", encodeURIComponent(datasetId))
    .replace(":chunkId", encodeURIComponent(chunkId)).replace(":datasetId", encodeURIComponent(datasetId)) + query;
}

for (const mode of ["mock", "simulated"] as const) {
  describe(`${mode} HTTP contract`, () => {
    let send: Send;
    let close: () => Promise<void>;
    let failClock = false;
    let timestamp = "2026-11-25T19:53:57.589Z";
    const clock = { now: () => {
      if (failClock) throw new Error("Injected clock failure");
      return new Date(timestamp);
    } };
    beforeEach(async () => {
      failClock = false;
      timestamp = "2026-11-25T19:53:57.589Z";
      if (mode === "mock") {
        const server = setupServer(...createMockHandlers(clock));
        server.listen({ onUnhandledRequest: "error" });
        send = async (operation, options = {}) => {
          const response = await fetch(`http://agentcontext.test${url(operation, options.id, options.agentId, options.memberId, options.grantId, options.query, options.collectionId, options.documentId, options.noteId, options.connectorId, options.sourceId, options.jobId, options.sessionId, options.reviewId, options.publicationId, options.revisionId, options.chunkId, options.datasetId, options.executionId, options.policyId).replace(":planId",encodeURIComponent(options.planId ?? "missing")).replace(":templateId",encodeURIComponent(options.templateId ?? "knowledge-assistant")).replace(":artifactId", encodeURIComponent(options.artifactId ?? "artifact-" + "0".repeat(64))).replace(":version", encodeURIComponent(options.version ?? "1")).replace(":triggerId",encodeURIComponent(options.triggerId ?? "missing")).replace(":approvalId",encodeURIComponent(options.approvalId ?? "missing")).replace(":taskId",encodeURIComponent(options.taskId ?? "missing")).replace(":notificationId", encodeURIComponent(options.notificationId ?? "missing")).replace(":conversationId", encodeURIComponent(options.conversationId ?? "missing")).replace(":operationId", encodeURIComponent(options.operationId ?? "missing"))}`, {
            method: apiContract[operation].method,
            headers: {
              ...(options.principal ? { "x-demo-principal": options.principal } : {}),
              cookie: options.cookie ?? "agentcontext_session=invalid",
              ...(options.csrf ? { "x-csrf-token": options.csrf } : {}),
              ...(options.origin ? { origin: options.origin } : {}),
              ...(options.body !== undefined ? { "content-type": options.contentType ?? "application/json" } : {})
            },
            ...(options.body !== undefined ? { body: options.body } : {})
          });
          return {
            status: response.status, body: response.status === 204 ? null : await response.json() as unknown,
            cookies: response.headers.getSetCookie()
          };
        };
        close = async () => { server.close(); };
      } else {
        const app = buildServer(clock, { bootstrapOwner: null });
        send = async (operation, options = {}) => {
          const response = await app.inject({
            method: apiContract[operation].method,
            url: url(operation, options.id, options.agentId, options.memberId, options.grantId, options.query, options.collectionId, options.documentId, options.noteId, options.connectorId, options.sourceId, options.jobId, options.sessionId, options.reviewId, options.publicationId, options.revisionId, options.chunkId, options.datasetId, options.executionId, options.policyId).replace(":planId",encodeURIComponent(options.planId ?? "missing")).replace(":templateId",encodeURIComponent(options.templateId ?? "knowledge-assistant")).replace(":artifactId", encodeURIComponent(options.artifactId ?? "artifact-" + "0".repeat(64))).replace(":version", encodeURIComponent(options.version ?? "1")).replace(":triggerId",encodeURIComponent(options.triggerId ?? "missing")).replace(":approvalId",encodeURIComponent(options.approvalId ?? "missing")).replace(":taskId",encodeURIComponent(options.taskId ?? "missing")).replace(":notificationId", encodeURIComponent(options.notificationId ?? "missing")).replace(":conversationId", encodeURIComponent(options.conversationId ?? "missing")).replace(":operationId", encodeURIComponent(options.operationId ?? "missing")),
            headers: {
              ...(options.principal ? { "x-demo-principal": options.principal } : {}),
              cookie: options.cookie ?? "agentcontext_session=invalid",
              ...(options.csrf ? { "x-csrf-token": options.csrf } : {}),
              ...(options.origin ? { origin: options.origin } : {}),
              ...(options.body !== undefined ? { "content-type": options.contentType ?? "application/json" } : {})
            },
            ...(options.body !== undefined ? { payload: options.body } : {})
          });
          const cookies = response.headers["set-cookie"];
          return {
            status: response.statusCode, body: response.statusCode === 204 ? null : response.json() as unknown,
            cookies: typeof cookies === "string" ? [cookies] : cookies ?? []
          };
        };
        close = () => app.close();
      }
    });
    afterEach(async () => { await close(); });

    async function checkResponse(operation: Operation, expected: number, options?: RequestOptions) {
      let actual = options;
      if (options?.principal && !options.cookie && ["owner", "editor", "viewer"].includes(options.principal)) {
        const name = options.principal === "owner" ? (operation === "resetDemo" ? "olivia" : "daniel")
          : options.principal === "editor" ? "alex" : "jordan";
        const login = await send("login", { body: JSON.stringify({ email: `${name}@example.test`, password: demoPassword }) });
        expect(login.status).toBe(200);
        actual = { ...options, ...session(login) };
      }
      if (actual?.useCurrentControlPin) actual = { ...actual, body: await controlPin(actual) };
      const response = await send(operation, actual);
      expect(response.status).toBe(expected);
      const schemas: Record<number, { parse: (value: unknown) => unknown }> = apiContract[operation].responses;
      expect(schemas[response.status], `${operation} returned undeclared ${response.status}`).toBeDefined();
      schemas[response.status]?.parse(response.body);
      return response;
    }

    async function controlPin(options: RequestOptions) {
      const response = await send("listDemoScenarios", {cookie: options.cookie!});
      const state = apiContract.listDemoScenarios.responses[200].parse(response.body).data;
      return JSON.stringify({expectedGeneration:state.generation,expectedRevision:state.revision});
    }

    async function check(operation: Operation, expected: number, options?: RequestOptions) {
      return (await checkResponse(operation, expected, options)).body;
    }

    async function delegateSource(actor: RequestOptions, connectorId: string, providerResourceId: string, principalId: string) {
      return check("createConnectorGrant", 201, { ...actor, id: "workspace-checkout", connectorId, body: JSON.stringify({
        expectedRevision: 0, principalId, target: { providerResourceId, capability: "read", region: null },
        authorisation: { kind: "delegation", purposes: ["interactive", "derived-read"] }, expiresAt: Date.parse(timestamp) + 86400000
      }) });
    }
    function session(response: HttpResult) {
      const cookie = response.cookies.find((value) => value.startsWith("agentcontext_session="))?.split(";")[0];
      const data = response.body as { data: { csrfToken: string } };
      if (!cookie || !data.data.csrfToken) throw new Error("Missing session cookies");
      return { cookie, csrf: data.data.csrfToken };
    }

    // The shared operation has passed its own guard by the time it validates the successful body.
    // Advance exactly here to exercise the separate Fastify/MSW check immediately before serialization.
    async function expireAtDisclosure(route: RequestOptions, instant: number) {
      const schema = apiContract.inspectConnectorGovernance.responses[200];
      const parse = schema.parse.bind(schema);
      const boundary = vi.spyOn(schema, "parse").mockImplementationOnce((...args) => {
        const prepared = parse(...args);
        timestamp = new Date(instant).toISOString();
        return prepared;
      });
      try {
        expect(await check("inspectConnectorGovernance", 409, route)).toMatchObject({ code: "CONFLICT" });
        expect(boundary).toHaveBeenCalledOnce();
      } finally { boundary.mockRestore(); }
      return apiContract.inspectConnectorGovernance.responses[200].parse(await check("inspectConnectorGovernance", 200, route)).data;
    }

    it("withholds expiring delegations and credentials at final disclosure and recovers a fresh projection", async () => {
      const login = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "daniel@example.test", password: demoPassword }) }));
      const ws = { ...login, id: "workspace-cloud" };
      await check("updateWorkspace", 200, { ...ws, body: JSON.stringify({ name: "Cloud Operations", description: "", connectorAccessMode: "independent" }) });
      const created = apiContract.createIndependentAwsConnector.responses[201].parse(await check("createIndependentAwsConnector", 201, {
        ...ws, body: JSON.stringify({ name: "Temporary checkout", partition: "aws", accountId: "000000000000",
          authentication: "temporary-session", enabledRegions: ["eu-west-1"], accessProfile: "lambda-cloudwatch-readonly-v1" })
      })).data;
      const route = { ...ws, connectorId: created.id };
      await check("operateIndependentAwsConnector", 200, { ...route, body: JSON.stringify({ operation: "verify", expectedRevision: created.accessRevision }) });
      const credential = apiContract.inspectConnectorGovernance.responses[200].parse(await check("inspectConnectorGovernance", 200, route)).data;
      const expiresAt = Date.parse(timestamp) + 100;
      await check("createConnectorGrant", 201, { ...route, body: JSON.stringify({ principalId: "user-alex", expectedRevision: 0, target: credential.targets[0],
        authorisation: { kind: "delegation", purposes: ["interactive"] }, expiresAt }) });
      expect(await expireAtDisclosure(route, expiresAt)).toMatchObject({ active: true, grants: [{ effectiveStatus: "expired", effectivePurposes: [] }] });
      expect(await expireAtDisclosure(route, credential.expiresAt!)).toMatchObject({ credentialStatus: "expired", active: false, targets: [], grants: [] });
    });

    it("withholds a prepared active consent at equality and returns its scoped history on a fresh read", async () => {
      const login = async (name: string) => session(await checkResponse("login", 200, { body: JSON.stringify({ email: name + "@example.test", password: demoPassword }) }));
      await check("addMember", 201, { ...await login("daniel"), body: JSON.stringify({ email: "olivia@example.test", role: "owner" }) });
      const route = { ...await login("olivia"), id: "workspace-platform", connectorId: "connector-northstar-aws" };
      const credential = apiContract.inspectConnectorGovernance.responses[200].parse(await check("inspectConnectorGovernance", 200, route)).data;
      const target = credential.targets.find(t => t.capability === "cloudwatch:metrics")!;
      const expiresAt = Date.parse(timestamp) + 100;
      const authorisation = { kind: "background-consent", agentProfileId: "agent-lambda-investigator", agentProfileVersionId: "agent-lambda-investigator-v1", selectionRevision: 0, delegationId: null };
      const body = { expectedRevision: 0, principalId: "user-daniel", expiresAt, target, authorisation };
      await check("createConnectorGrant", 400, { ...route, body: JSON.stringify({ ...body, authorisation: { kind: "background-consent", agentProfileId: authorisation.agentProfileId } }) });
      expect(await check("createConnectorGrant", 201, { ...route, body: JSON.stringify(body) })).toMatchObject({ data: { grants: [{ effectiveStatus: "active" }] } });
      expect(await expireAtDisclosure(route, expiresAt)).toMatchObject({ grants: [{ authorisation, effectiveStatus: "expired", effectivePurposes: [] }] });
    });

    it("enforces personal connector grants, retirement and safe disclosure in both transports", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, { body: JSON.stringify({ email, password: demoPassword }) }));
      const creator = await login("maya@example.test"), member = await login("sam@example.test"), admin = await login("olivia@example.test");
      const id = "workspace-checkout";
      const created = await check("createConnector", 201, { ...creator, id, body: JSON.stringify({ provider: "github",
        name: "Personal repository", configuration: { accountLabel: "Synthetic" } }) }) as { data: { id: string } };
      const scope = { id, connectorId: created.data.id };
      for (const actor of [member, admin]) await check("inspectConnectorGovernance", 404, { ...actor, ...scope });
      await check("inspectConnectorGovernance", 401, scope);
      const input = { principalId: "user-sam", expectedRevision: 0, authorisation: { kind: "delegation", purposes: ["interactive"] },
        target: { providerResourceId: "repo-checkout", capability: "read", region: null }, expiresAt: Date.parse(timestamp) + 3600000 };
      await check("createConnectorGrant", 403, { cookie: creator.cookie, ...scope, body: JSON.stringify(input) });
      await check("createConnectorGrant", 400, { ...creator, ...scope, body: JSON.stringify({ ...input, trustedBackground: true }) });
      await check("createConnectorGrant", 404, { ...member, ...scope, body: JSON.stringify(input) });
      const grant = apiContract.createConnectorGrant.responses[201].parse(await check("createConnectorGrant", 201, {
        ...creator, ...scope, body: JSON.stringify(input) })).data.grants[0]!;
      await check("createConnectorGrant", 409, { ...creator, ...scope, body: JSON.stringify(input) });
      const list = async () => apiContract.listConnectors.responses[200].parse(await check("listConnectors", 200, { ...member, id })).data;
      expect((await list()).find(c => c.id === scope.connectorId)?.resources.map(r => r.providerResourceId)).toEqual(["repo-checkout"]);
      // Commit a competing revocation after the management read, before its prepared body leaves the handler.
      const inspect = ConnectorGovernance.prototype.inspect;
      const held = vi.spyOn(ConnectorGovernance.prototype, "inspect").mockImplementationOnce(async function (this: ConnectorGovernance, ...args) {
        const prepared = await inspect.apply(this, args);
        await this.revoke(args[0], args[1], args[2], grant.id, 1, args[3]);
        return prepared;
      });
      try { await check("inspectConnectorGovernance", 409, { ...creator, ...scope }); }
      finally { held.mockRestore(); }
      expect(await check("inspectConnectorGovernance", 200, { ...creator, ...scope })).toMatchObject({
        data: { revision: 2, grants: [{ id: grant.id, effectiveStatus: "revoked", effectivePurposes: [] }] }
      });
      expect((await list()).some(c => c.id === scope.connectorId)).toBe(false);
      const replacement = apiContract.createConnectorGrant.responses[201].parse(await check("createConnectorGrant", 201, {
        ...creator, ...scope, body: JSON.stringify({ ...input, expectedRevision: 2 }) })).data.grants[1]!;
      await check("revokeConnectorGrant", 200, { ...creator, ...scope, grantId: replacement.id, body: JSON.stringify({ expectedRevision: 3 }) });
      expect((await list()).some(c => c.id === scope.connectorId)).toBe(false);
      const retired = apiContract.revokeConnectorCredential.responses[200].parse(await check("revokeConnectorCredential", 200, {
        ...creator, ...scope, body: JSON.stringify({ expectedRevision: 4 }) }));
      expect(retired.data).toMatchObject({ revision: 5, active: false, targets: [], grants: [] });
    });

    it("requires current owner and mutation sessions for workspace tool policy management", async () => {
      const login = async (name: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: name + "@example.test", password: demoPassword })
      }));
      const manager = await login("daniel"), editor = await login("alex"), viewer = await login("jordan"), orgOwner = await login("olivia");
      const policy = { name: "Review metrics", subject: { kind: "members" }, tool: { kind: "exact", id: "lambda-metrics", version: 1 },
        agentProfileId: null, scope: { kind: "any" }, status: "active", effect: "approval-required", expiresAt: null };
      const body = JSON.stringify(policy);
      await check("listToolPolicies", 401);
      await check("listJiraPolicyScopes", 401);
      expect(await check("listJiraPolicyScopes", 200, manager)).toEqual({ data: [] });
      for (const user of [editor, viewer, orgOwner]) {
        await check("listToolPolicies", 403, user);
        await check("listJiraPolicyScopes", 403, user);
        await check("createToolPolicy", 403, { ...user, body });
      }
      await check("createToolPolicy", 403, { cookie: manager.cookie, body });
      await check("createToolPolicy", 400, { ...manager, body: JSON.stringify({ ...policy, principalId: "another" }) });
      await check("createToolPolicy", 404, { ...manager, body: JSON.stringify({ ...policy, subject: { kind: "user", userId: "absent" } }) });
      const created = apiContract.createToolPolicy.responses[201].parse(await check("createToolPolicy", 201, { ...manager, body })).data;
      expect(await check("listToolPolicies", 200, manager)).toEqual({ data: [created] });
      const edit = { ...manager, policyId: created.id, body: JSON.stringify({ expectedRevision: 1, policy: { ...policy, status: "disabled" } }) };
      expect(await check("updateToolPolicy", 200, edit)).toMatchObject({ data: { id: created.id, revision: 2, status: "disabled" } });
      await check("updateToolPolicy", 409, edit);
      await check("logout", 204, { ...manager, body: "{}" });
      await check("listToolPolicies", 401, manager);
      await check("updateToolPolicy", 401, edit);
    });

    it("exposes only redacted lifecycle metadata and retires an unavailable policy through the canonical routes", async () => {
      const login = async (name: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: name + "@example.test", password: demoPassword })
      }));
      const manager = await login("daniel"), editor = await login("alex"), viewer = await login("jordan"), nonmember = await login("olivia");
      const policy = { name: "Protected name for selected user", subject: { kind: "user", userId: "user-alex" },
        tool: { kind: "family", id: "lambda-metrics" }, agentProfileId: null, scope: { kind: "any" }, status: "active", effect: "deny", expiresAt: null };
      const created = apiContract.createToolPolicy.responses[201].parse(await check("createToolPolicy", 201,
        { ...manager, body: JSON.stringify(policy) })).data;
      const body = JSON.stringify({ expectedRevision: 1 }), policyId = created.id;
      const summary = { id: policyId, revision: 1, status: "active", effect: "deny", selectorsAvailable: true };
      expect(await check("listToolPolicyLifecycle", 200, manager)).toEqual({ data: [summary] });
      await check("listToolPolicyLifecycle", 401);
      for (const actor of [editor, viewer, nonmember]) {
        await check("listToolPolicyLifecycle", 403, actor);
        await check("retireToolPolicy", 403, { ...actor, policyId, body });
      }
      await check("retireToolPolicy", 403, { cookie: manager.cookie, body, policyId });
      await check("retireToolPolicy", 404, { ...manager, id: "workspace-cloud", policyId, body });
      await check("removeMember", 204, { ...manager, memberId: "membership-workspace-platform-alex" });
      expect(await check("listToolPolicies", 200, manager)).toEqual({ data: [] });
      expect(await check("listToolPolicyLifecycle", 200, manager)).toEqual({ data: [{ ...summary, selectorsAvailable: false }] });
      await check("retireToolPolicy", 409, { ...manager, policyId, body: JSON.stringify({ expectedRevision: 2 }) });
      await check("retireToolPolicy", 400, { ...manager, policyId, body: JSON.stringify({ expectedRevision: 1, policy }) });
      expect(await check("retireToolPolicy", 200, { ...manager, policyId, body })).toEqual({ data: { id: policyId, revision: 2, status: "retired" } });
      expect(await check("listToolPolicyLifecycle", 200, manager)).toEqual({ data: [] });
      await check("retireToolPolicy", 404, { ...manager, policyId, body });
    });

    it.each(["create", "retire"] as const)("rejects revocation of the real initiating session between policy preparation and commit for %s", async operation => {
      const login = () => checkResponse("login", 200, { body: JSON.stringify({ email: "daniel@example.test", password: demoPassword }) });
      const manager = session(await login());
      const policy = { name: "Current session", subject: { kind: "members" }, tool: { kind: "family", id: "lambda-metrics" },
        agentProfileId: null, scope: { kind: "any" }, status: "active", effect: "deny", expiresAt: null };
      const existing = operation === "retire" ? apiContract.createToolPolicy.responses[201].parse(await check("createToolPolicy", 201,
        { ...manager, body: JSON.stringify(policy) })).data : undefined;
      let logout: (() => Promise<void>) | undefined;
      const mutationSession = AuthenticationService.prototype.mutationSession;
      const auth = vi.spyOn(AuthenticationService.prototype, "mutationSession").mockImplementation(function (this: AuthenticationService, token, csrf) {
        logout = () => this.logout(token, csrf, "test-policy-revocation");
        return mutationSession.call(this, token, csrf);
      });
      const commit = InMemoryToolPolicies.prototype.commit;
      const repository = vi.spyOn(InMemoryToolPolicies.prototype, "commit").mockImplementationOnce(async function (this: InMemoryToolPolicies, ...args) {
        if (!logout) throw new Error("Missing initiating session");
        await logout();
        return commit.call(this, ...args);
      });
      try {
        if (existing) await check("retireToolPolicy", 401, { ...manager, policyId: existing.id, body: JSON.stringify({ expectedRevision: 1 }) });
        else await check("createToolPolicy", 401, { ...manager, body: JSON.stringify(policy) });
        expect(repository).toHaveBeenCalledTimes(1);
        expect(await check("listToolPolicies", 200, session(await login()))).toEqual({ data: existing ? [existing] : [] });
      } finally { auth.mockRestore(); repository.mockRestore(); }
    });

    it("binds private authoring reads and reviewed mutations to the originating session in both transports",async()=>{
      const login = async (name: string) => session(await checkResponse("login",200,{body:JSON.stringify({email:name+"@example.test",password:demoPassword})}));
      await check("loadDemoScenario",204,{...await login("olivia"),id:"knowledge-assistant",useCurrentControlPin: true});
      const user = await login("daniel");
      const { generation } = apiContract.listAgentTemplates.responses[200].parse(await check("listAgentTemplates",200,user)).data;
      const body = JSON.stringify({profileId:"agent-knowledge-assistant",versionId:"agent-knowledge-assistant-v2",generation,base:null});
      await check("startSkillAuthoring",403,{cookie:user.cookie,body});
      const start = apiContract.startSkillAuthoring.responses[200].parse(await check("startSkillAuthoring",200,{...user,body})).data;
      await check("getSkillAuthoring",404,{...await login("daniel"),sessionId:start.id});
      const opts = {...user,sessionId:start.id};
      const answer = JSON.stringify({revision:0,command:{kind:"answer",field:"objective",text:"Answer questions using published runbooks."}});
      const changed=apiContract.changeSkillAuthoring.responses[200].parse(await check("changeSkillAuthoring",200,{...opts,body:answer})).data;
      expect(changed).toMatchObject({calls:1,revision:1,assessment:{question:{field:"exceptions"}}});
      await check("changeSkillAuthoring",409,{...opts,body:answer});
      await check("changeSkillAuthoring",400,{...opts,body:JSON.stringify({revision:1,command:{kind:"publish",scope:"organisation"}})});
      expect(apiContract.getSkillAuthoring.responses[200].parse(await check("getSkillAuthoring",200,opts)).data).toEqual(changed);
    });
    it("discovers exact system templates and publishes a revalidated configuration with provenance", async () => {
      const login = async (name: string) => session(await checkResponse("login",200,{body:JSON.stringify({email:name+"@example.test",password:demoPassword})}));
      const admin = await login("olivia");
      await check("loadDemoScenario",204,{...admin,id:"knowledge-assistant",useCurrentControlPin: true});
      const user = await login("daniel"), viewer = await login("jordan");
      await check("listAgentTemplates",401);
      const library = apiContract.listAgentTemplates.responses[200].parse(await check("listAgentTemplates",200,user)).data;
      expect(library.versions.map(v => v.id)).toEqual(["lambda-insights","knowledge-assistant","lambda-scout","github-repository-investigation"]);
      expect(library.versions.at(-1)).toMatchObject({ supported: true, configurable: false, missing: ["github-resource"] });
      const detail = apiContract.getAgentTemplateVersion.responses[200].parse(await check("getAgentTemplateVersion",200,user)).data;
      expect(detail.requiredSkills).toEqual([{id:"answer-published-knowledge",version:1}]);
      await check("getAgentTemplateVersion",404,{...user,version:"2"});
      const template = { id: detail.id, version: 1 }, inputs = { name: "Template parity", knowledgeScopes: [{ type:"collection",workspaceId:"workspace-checkout",collectionId:"collection-checkout" }] };
      const q = { template, generation: library.generation, inputs, optionalTools:[], optionalSkills:[] };
      await check("validateAgentTemplate",403,{cookie:user.cookie,body:JSON.stringify(q)});
      await check("validateAgentTemplate",403,{...viewer,body:JSON.stringify(q)});
      await check("validateAgentTemplate",400,{...user,body:JSON.stringify({...q,inputs:{...inputs,graph:"substitute"}})});
      const validated = apiContract.validateAgentTemplate.responses[200].parse(await check("validateAgentTemplate",200,{...user,body:JSON.stringify(q)})).data;
      expect(validated.profile?.composition.skills).toEqual(detail.requiredSkills);
      expect(validated.readiness.issues).toEqual([]);
      const saved = apiContract.publishAgentProfile.responses[200].parse(await check("publishAgentProfile",200,{...user,body:JSON.stringify({
        fromTemplate:q,profileId:null,expectedVersionId:null,expectedRevision:0 })})).data;
      const history = apiContract.getProfileConfiguration.responses[200].parse(await check("getProfileConfiguration",200,{...user,agentId:saved.id})).data;
      expect(history.versions).toHaveLength(1);
      expect(history.versions[0]).toMatchObject({sourceTemplate:template, configuration:validated.profile!.composition});
      expect(history.versions[0]?.configuration).not.toHaveProperty("sourceTemplate");
      const publish = (name: string) => ({...user, body:JSON.stringify({fromTemplate:{...q,inputs:{...inputs,name}},
        profileId:null,expectedVersionId:null,expectedRevision:0})});
      expect(await check("publishAgentProfile",409,publish(inputs.name))).toMatchObject({details:{publicationOutcome:"rejected"}});
      const before = apiContract.listAgents.responses[200].parse(await check("listAgents",200,user)).data;
      // The write has returned successfully when transport validates the outgoing receipt.
      const receipt = vi.spyOn(apiContract.publishAgentProfile.responses[200],"parse").mockImplementationOnce(() => {
        throw new PlatformConflictError("Receipt unavailable");
      });
      try {
        const error = ApiError.parse(await check("publishAgentProfile",409,publish("Lost publication receipt")));
        expect(error.details).toBeUndefined();
      } finally { receipt.mockRestore(); }
      const after = apiContract.listAgents.responses[200].parse(await check("listAgents",200,user)).data;
      const added = after.filter(a => !before.some(b => b.id === a.id));
      expect(added).toHaveLength(1);
      const committed = apiContract.getProfileConfiguration.responses[200].parse(await check("getProfileConfiguration",200,{...user,agentId:added[0]!.id})).data;
      expect(committed.versions).toHaveLength(1);
    });

    it("publishes and inspects immutable management resources through authenticated canonical operations", async () => {
      const login = async (name:string) => session(await checkResponse("login",200,{body:JSON.stringify({email:name+"@example.test",password:demoPassword})}));
      const admin=await login("olivia");
      await check("loadDemoScenario",204,{...admin,id:"knowledge-assistant",useCurrentControlPin: true});
      const user=await login("daniel"),viewer=await login("jordan");
      await check("getAgentCatalog",401);
      const catalog=apiContract.getAgentCatalog.responses[200].parse(await check("getAgentCatalog",200,user)).data;
      const entry=catalog.archetypes.find(a=>a.template?.name==="Knowledge Assistant")!;
      const options=apiContract.getBindingOptions.responses[200].parse(await check("getBindingOptions",200,user)).data;
      const t=entry.template!, scope=options.find(o=>o.scope.type==="collection")!.scope;
      const proposal={name:"Transport management",description:"",profileId:null,expectedVersionId:null,expectedRevision:0,composition:{
        archetype:{id:entry.definition.id,version:entry.definition.version},tools:t.requiredTools.map(tool=>({tool})),skills:t.defaultSkills,knowledgeScopes:[scope],
        connectorBindings:[],executionLimits:t.executionLimits,modelConfiguration:t.modelConfiguration,policyReferences:t.policyReferences}};
      const body=JSON.stringify(proposal);
      await check("publishAgentProfile",403,{cookie:user.cookie,body});
      await check("publishAgentProfile",403,{...viewer,body});
      await check("validateAgentProfile",200,{...user,body});
      const profile=apiContract.publishAgentProfile.responses[200].parse(await check("publishAgentProfile",200,{...user,body})).data;
      const agent={...user,agentId:profile.id};
      await check("getProfileConfiguration",404,{...agent,id:"workspace-cloud"});
      const view=apiContract.getProfileConfiguration.responses[200].parse(await check("getProfileConfiguration",200,{...viewer,agentId:profile.id})).data;
      expect(view.canEdit).toBe(false);
      expect(view.effectiveReadiness).toMatchObject({ ready: false, selectionStatus: "none" });
      const skill=apiContract.publishAgentSkill.responses[200].parse(await check("publishAgentSkill",200,{...user,body:JSON.stringify({
        skillId:null,expectedVersion:0,scope:"user",status:"active",tools:[],name:"My skill",description:"",instructions:"Private HTTP fixture"})})).data;
      expect(JSON.stringify(await check("getAgentCatalog",200,viewer))).not.toContain("Private HTTP fixture");
      await check("selectPrivateSkill",200,{...agent,body:JSON.stringify({expectedVersionId:profile.currentVersionId,expectedRevision:0,skill:{id:skill.id,version:1}})});
      const detail = async () => apiContract.getProfileConfiguration.responses[200].parse(await check("getProfileConfiguration",200,agent)).data;
      expect(await detail()).toMatchObject({ selectionRevision: 1, effectiveReadiness: {ready:true, selectionStatus:"compatible"} });
      const clear = { expectedVersionId:profile.currentVersionId, expectedRevision:0, skill:null };
      await check("selectPrivateSkill",409,{...agent,body:JSON.stringify(clear)});
      await check("selectPrivateSkill",200,{...agent,body:JSON.stringify({...clear,expectedRevision:1})});
      expect(await detail()).toMatchObject({ selectionRevision: 2, effectiveReadiness: {ready:true, selectionStatus:"none"} });
      const change=JSON.stringify({status:"disabled",expectedRevision:1,expectedVersionId:profile.currentVersionId});
      await check("changeAgentLifecycle",200,{...agent,body:change});
      await check("changeAgentLifecycle",409,{...agent,body:change});
    });

    it("starts a protected investigation, checks principal and CSRF, and discloses the correct execution mode", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, { body: JSON.stringify({ email, password: demoPassword }) }));
      await check("startInvestigation",401,{ body: "{}" });
      await check("getInvestigationResult",401);
      const admin = await login("olivia@example.test");
      await check("loadDemoScenario",204,{ ...admin,id:"lambda-investigation",useCurrentControlPin: true });
      const member = await login("daniel@example.test"), other = await login("alex@example.test");
      const investigation = { question: "What does the published checkout runbook recommend?" };
      const start = { agentProfileId:"agent-lambda-investigator",idempotencyKey:"http-report",investigation };
      const body = JSON.stringify(start);
      await check("startInvestigation",403,{ cookie:member.cookie,body });
      await check("startInvestigation",400,{ ...member,body:JSON.stringify({ ...start,principalId:"another-user" }) });
      const created = apiContract.startInvestigation.responses[202].parse(await check("startInvestigation",202,{ ...member,body })).data;
      expect(created.status).toBe("succeeded");
      expect(JSON.stringify(created)).not.toContain(investigation.question);
      const { executionId } = created;
      const report = apiContract.getInvestigationResult.responses[200].parse(await check("getInvestigationResult",200,{ ...member,executionId })).data;
      expect(report.executionId).toBe(executionId);
      expect(report.mode).toBe(mode === "mock" ? "browser-replay" : "simulated-graph");
      if (mode === "mock") expect(report.evidence).toEqual([]); else expect(report.citations.length).toBeGreaterThan(0);
      await check("getInvestigationResult",404,{ ...other,executionId });
      await check("getInvestigationResult",404,{ ...member,id:"workspace-cloud",executionId });
      expect(await check("startInvestigation",202,{ ...member,body })).toEqual({ data:created });
      await check("startInvestigation",409,{ ...member,body:JSON.stringify({ ...start,investigation:{ question:"Other question" } }) });
    });

    it("protects the knowledge question, completed answer and graph-specific result route", async () => {
      const login = async (email: string) => session(await checkResponse("login",200,{body:JSON.stringify({email,password:demoPassword})}));
      await check("startKnowledgeQuestion",401,{body:"{}"});
      await check("getKnowledgeAnswer",401);
      const admin = await login("olivia@example.test");
      await check("loadDemoScenario",204,{...admin,id:"knowledge-assistant",useCurrentControlPin: true});
      const member = await login("daniel@example.test"), other = await login("alex@example.test");
      const start = {agentProfileId:"agent-knowledge-assistant",idempotencyKey:"ask-once",knowledgeQuestion:{question:"Which service handles checkout order processing?"}};
      const body = JSON.stringify(start);
      await check("startKnowledgeQuestion",403,{cookie:member.cookie,body});
      await check("startKnowledgeQuestion",400,{...member,body:JSON.stringify({...start,workspaceId:"other"})});
      const created = apiContract.startKnowledgeQuestion.responses[202].parse(await check("startKnowledgeQuestion",202,{...member,body})).data;
      expect(created.status).toBe("succeeded");
      const {executionId} = created;
      const answer = apiContract.getKnowledgeAnswer.responses[200].parse(await check("getKnowledgeAnswer",200,{...member,executionId})).data;
      expect(answer.question).toBe(start.knowledgeQuestion.question);
      expect(answer.mode).toBe(mode === "mock" ? "browser-replay" : "simulated-graph");
      if (mode === "mock") expect(answer.evidence).toEqual([]); else expect(answer.claims[0]?.text).toContain("Order Worker");
      await check("getInvestigationResult",404,{...member,executionId});
      await check("getKnowledgeAnswer",404,{...other,executionId});
      await check("getKnowledgeAnswer",404,{...member,id:"workspace-cloud",executionId});
      expect(await check("startKnowledgeQuestion",202,{...member,body})).toEqual({data:created});
      await check("startKnowledgeQuestion",409,{...member,body:JSON.stringify({...start,knowledgeQuestion:{question:"Changed?"}})});
    });

    it("requires native approval and current requester access for a synthetic Jira result",async()=>{
      const login=async(name:string)=>session(await checkResponse("login",200,{body:JSON.stringify({email:name+"@example.test",password:demoPassword})}));
      const admin=await login("olivia");
      await check("loadDemoScenario",204,{...admin,id:"jira-follow-up",useCurrentControlPin: true});
      const member=await login("daniel"),reviewer=await login("maya"),viewer=await login("jordan");
      const body=JSON.stringify({agentProfileId:"agent-checkout-follow-up",idempotencyKey:"jira-http",
        jiraTask:{question:"Create a follow-up task for the checkout investigation."}});
      await check("getMonitoringResult",401);
      await check("getJiraTaskResult",401);
      await check("startAgentRun",403,{cookie:member.cookie,body});
      if(mode==="mock"){
        await check("startAgentRun",404,{...member,body}); await check("getJiraTaskResult",404,member);
        expect(await check("listHumanApprovals",200,reviewer)).toEqual({data:[]}); return;
      }
      const run=apiContract.startAgentRun.responses[202].parse(await check("startAgentRun",202,{...member,body})).data;
      expect(run.kind).toBe("jiraTask");const executionId=run.id;
      const list=async()=>apiContract.listHumanApprovals.responses[200].parse(await check("listHumanApprovals",200,reviewer)).data;
      await expect.poll(async()=>(await list()).length).toBe(1); const approvalId=(await list())[0]!.id;
      await check("getJiraTaskResult",404,{...member,executionId});
      await check("getHumanApproval",404,{...viewer,approvalId});
      const resolve={approvalId,body:JSON.stringify({expectedRevision:1,decision:"approved",reason:"reviewed"})};
      await check("resolveHumanApproval",404,{...member,...resolve});
      await check("resolveHumanApproval",200,{...reviewer,...resolve});
      await expect.poll(async()=>apiContract.readRunEvents.responses[200].parse(await check("readRunEvents",200,{...member,executionId})).data.run.status).toBe("succeeded");
      expect(await check("getJiraTaskResult",200,{...member,executionId})).toMatchObject({data:{executionId,issue:{provider:"synthetic-jira",issueKey:"CHECKOUT-1"}}});
      await check("getJiraTaskResult",404,{...reviewer,executionId});
      await check("getJiraTaskResult",404,{...member,executionId,id:"workspace-cloud"});
      await check("getInvestigationResult",404,{...member,executionId});
    });

    it.each(["investigation","knowledgeQuestion"] as const)("queues and reopens an authorised %s interaction",async kind=>{
      const login=async(name:string)=>session(await checkResponse("login",200,{body:JSON.stringify({email:name+"@example.test",password:demoPassword})}));
      const admin=await login("olivia");
      await check("loadDemoScenario",204,{...admin,id:kind==="investigation"?"lambda-investigation":"knowledge-assistant",useCurrentControlPin: true});
      const member=await login("daniel"),other=await login("alex");
      const question=kind==="investigation"?"Why has checkout Lambda duration increased?":"Which service handles checkout order processing?";
      const input={agentProfileId:kind==="investigation"?"agent-lambda-investigator":"agent-knowledge-assistant",idempotencyKey:"first-ui", [kind]:{question}};
      const body=JSON.stringify({...input,expectedProfileVersionId:input.agentProfileId + "-v2"});
      const priorRuns = await check("listAgentRuns",200,member);
      for (const rejected of ["ç•Œ".repeat(801), "AC_CANARY_HTTP_INPUT", " ".repeat(4096) + question]) {
        const reply = await check("startAgentRun",400,{...member,body:JSON.stringify({...input,[kind]:{question:rejected}})});
        expect(JSON.stringify(reply)).not.toContain(rejected);
      }
      await check("startAgentRun",409,{...member,body:JSON.stringify({...input,expectedProfileVersionId:"unreviewed-version"})});
      expect(await check("listAgentRuns",200,member)).toEqual(priorRuns);
      await check("startAgentRun",403,{cookie:member.cookie,body});
      const run=apiContract.startAgentRun.responses[202].parse(await check("startAgentRun",202,{...member,body})).data;
      expect(run.status).toBe("queued");
      const own={...member,executionId:run.id};
      await check("startAgentRun",409,{...member,body:JSON.stringify({...input,expectedProfileVersionId:"wrong-replay-version"})});
      expect(await check("getRunQuestion",200,own)).toEqual({data:{question}});
      expect(await check("startAgentRun",202,{...member,body})).toMatchObject({data:{id:run.id}});
      await check("startAgentRun",409,{...member,body:JSON.stringify({...input,[kind]:{question:"Different input"}})});
      await check("readRunEvents",401,{executionId:run.id});
      await check("readRunEvents",404,{...other,executionId:run.id});
      await check("getRunQuestion",404,{...other,executionId:run.id});
      await check("cancelAgentRun",404,{...other,executionId:run.id,body:"{}"});
      await check("getRunQuestion",404,{...own,id:"workspace-cloud"});
      await check("readExecutionTrace",401,{executionId:run.id});
      await check("readExecutionTrace",404,{...other,executionId:run.id});
      await check("readExecutionTrace",404,{...own,id:"workspace-cloud"});
      await check("readExecutionTrace",400,{...own,query:"?after=wrong"});
      const trace = apiContract.readExecutionTrace.responses[200].parse(await check("readExecutionTrace",200,own)).data;
      expect(trace).toMatchObject({ executionId:run.id, generation:run.simulationGeneration });
      expect(JSON.stringify(trace)).not.toContain(question);
      await check("readRunEvents",400,{...own,query:"?after=wrong"});
      await check("readRunEvents",409,{...own,query:"?after="+run.simulationGeneration+".99999."+run.id});
      const fetchPage=async(after?:string)=>apiContract.readRunEvents.responses[200].parse(await check("readRunEvents",200,{...own,...(after && {query:"?after="+after})})).data;
      await expect.poll(async()=>(await fetchPage()).run.status).toBe("succeeded");
      if (kind === "knowledgeQuestion") {
        const dataset = { name: "HTTP retrospective", description: "", cases: [{ id: "case", name: "Terminal run", referenceExecutionId: run.id,
          referenceAnswer: null, assertions: [{ id: "terminal", required: true, rule: { kind: "terminal", status: "succeeded" } }], harmonicMetrics: [] }] };
        const body = JSON.stringify(dataset);
        await check("createAgentDataset", 403, { cookie: member.cookie, body });
        const saved = apiContract.createAgentDataset.responses[201].parse(await check("createAgentDataset", 201, { ...member, body })).data;
        const datasetId = saved.id;
        await check("listAgentDatasets", 200, member);
        await check("createAgentDatasetVersion", 201, { ...member, datasetId, body: JSON.stringify({ ...dataset, expectedVersion: 1 }) });
        await check("listAgentDatasetVersions", 200, { ...member, datasetId });
        const submission = { datasetId, datasetVersion: 1, caseId: "case", executionId: run.id, idempotencyKey: "http" };
        expect(await check("submitAgentEvaluation", 403, { cookie: member.cookie, body: JSON.stringify(submission) }))
          .toMatchObject({ code: "FORBIDDEN" });
        const evaluated = apiContract.submitAgentEvaluation.responses[201].parse(await check("submitAgentEvaluation", 201,
          { ...member, body: JSON.stringify(submission) })).data;
        expect(await check("submitAgentEvaluation", 201, { ...member, body: JSON.stringify(submission) })).toEqual({ data: evaluated });
        expect(await check("submitAgentEvaluation", 409, { ...member, body: JSON.stringify({ ...submission, datasetVersion: 2 }) }))
          .toMatchObject({ code: "CONFLICT" });
        expect(evaluated).toMatchObject({ verdict: "pass", window: { mode: mode === "mock" ? "browser-replay" : "simulated-graph" } });
        await check("listAgentEvaluations", 200, member);
        await check("getAgentEvaluation", 200, { ...member, executionId: evaluated.id });
        await check("getAgentEvaluation", 401, { executionId: evaluated.id });
        const compare = { ...member, executionId: evaluated.id, datasetId: evaluated.id };
        await check("compareAgentEvaluations", 403, { ...compare, ...other });
        await check("compareAgentEvaluations", 404, { ...compare, datasetId: "missing" });
        expect(await check("compareAgentEvaluations", 200, compare)).toMatchObject({ data: { mode: "repeatability", compatible: true, changes: [] } });
        expect(await check("compareAgentEvaluations", 200, { ...compare, query: "?mode=candidate" })).toMatchObject({ data: { mode: "candidate", compatible: true } });
        await check("compareAgentEvaluations", 400, { ...compare, query: "?mode=other" });
      }
      const first=await fetchPage();
      let page=first;
      const events=[...page.events];
      while(page.more){page=await fetchPage(events.at(-1)!.eventId);events.push(...page.events);}
      expect(events.map(e=>e.sequence)).toEqual(events.map((_,i)=>i+1));
      expect(events[0]?.type).toBe("queued");expect(events.at(-1)?.type).toBe("succeeded");
      expect(events.some(e=>e.type==="tool-succeeded")).toBe(mode==="simulated");
      expect(JSON.stringify(events)).not.toContain(question);
      expect(await fetchPage(events.at(-1)!.eventId)).toMatchObject({events:[],more:false});
      expect(await check("cancelAgentRun",200,{...own,body:"{}"})).toMatchObject({data:{status:"succeeded"}});
      expect(await check("listAgentRuns",200,other)).toMatchObject({data:{runs:[]}});
      expect(await check("listAgentRuns",200,member)).toMatchObject({data:{runs:[{id:run.id,profileVersion:run.profileVersion}]}});
      if (kind === "knowledgeQuestion") {
        const [evaluation] = apiContract.listAgentEvaluations.responses[200].parse(await check("listAgentEvaluations", 200, member)).data;
        const schema = apiContract.getAgentEvaluation.responses[200], parse = schema.parse.bind(schema);
        const boundary = vi.spyOn(schema, "parse").mockImplementationOnce((...args) => {
          const prepared = parse(...args);
          timestamp = new Date(Date.parse(timestamp) + 86400_000 * 30).toISOString();
          return prepared;
        });
        try {
          const reply = await check("getAgentEvaluation", 401, { ...member, executionId: evaluation!.id });
          expect(JSON.stringify(reply)).not.toContain("verdict");
          expect(boundary).toHaveBeenCalledOnce();
        } finally { boundary.mockRestore(); }
      }
    });

    it("onboards, verifies, shares and revokes simulated AWS in both transport modes", async () => {
      const org = session(await send("login", { body: JSON.stringify({ email: "olivia@example.test", password: demoPassword }) }));
      const member = session(await send("login", { body: JSON.stringify({ email: "alex@example.test", password: demoPassword }) }));
      const settings = { name: "Parity account", accountId: "000000000001", partition: "aws", accessProfile: "lambda-cloudwatch-readonly-v1",
        enabledRegions: ["eu-west-1", "us-east-1"] };
      await check("listManagedAwsConnectors", 403, member);
      await check("listManagedAwsConnectors", 200, org);
      await check("createManagedAwsConnector", 400, { ...org, body: JSON.stringify({ ...settings, secretAccessKey: "invalid" }) });
      const created = apiContract.createManagedAwsConnector.responses[201].parse(await check("createManagedAwsConnector", 201,
        { ...org, body: JSON.stringify(settings) })).data;
      const connectorId = created.id;
      await check("createManagedAwsConnector", 409, { ...org, body: JSON.stringify(settings) });
      expect(await check("inspectManagedAwsConnector", 200, { ...org, connectorId })).toMatchObject({ data: { status: "pending_setup", setup: created.setup } });
      const active = apiContract.operateManagedAwsConnector.responses[200].parse(await check("operateManagedAwsConnector", 200,
        { ...org, connectorId, body: JSON.stringify({ operation: "verify", expectedRevision: 1 }) })).data;
      const scope = { providerResourceId: active.inventory[0]!.providerResourceId, region: "eu-west-1", capabilities: ["cloudwatch:metrics"] };
      const share = { workspaceId: "workspace-cloud", status: "active", expectedRevision: 0, resources: [scope] };
      await check("saveAwsWorkspaceShare", 200, { ...org, connectorId, body: JSON.stringify(share) });
      expect(await check("discoverAwsConnectors", 200, { ...member, id: "workspace-cloud" })).toEqual({ data: [
        { id: connectorId, name: settings.name, mode: "managed", resources: [scope] }
      ] });
      await check("saveAwsWorkspaceShare", 200, { ...org, connectorId,
        body: JSON.stringify({ workspaceId: "workspace-cloud", status: "revoked", expectedRevision: 1 }) });
      expect(await check("discoverAwsConnectors", 200, { ...member, id: "workspace-cloud" })).toEqual({ data: [] });
    });

    it("configures an Independent synthetic session through the existing authenticated transport", async () => {
      const ws = { ...session(await send("login", { body: JSON.stringify({ email: "daniel@example.test", password: demoPassword }) })), id: "workspace-cloud" };
      const input = { name: "Local synthetic session", accountId: "000000000000", partition: "aws",
        authentication: "temporary-session", enabledRegions: ["eu-west-1"], accessProfile: "lambda-cloudwatch-readonly-v1" };
      await check("createIndependentAwsConnector", 404, { ...ws, body: JSON.stringify(input) });
      await check("updateWorkspace", 200, { ...ws, body: JSON.stringify({ name: "Platform", description: "", connectorAccessMode: "independent" }) });
      const created = apiContract.createIndependentAwsConnector.responses[201].parse(await check("createIndependentAwsConnector", 201,
        { ...ws, body: JSON.stringify(input) })).data;
      const connectorId = created.id;
      expect(await check("listIndependentAwsConfigurations", 200, ws)).toMatchObject({ data: [{ id: connectorId, status: "pending_setup" }] });
      expect(await check("inspectIndependentAwsConnector", 200, { ...ws, connectorId })).toMatchObject({ data: { setup: { externalId: null }, authentication: "temporary-session" } });
      await check("inspectIndependentAwsConnector", 404, { ...ws, connectorId, id: "workspace-platform" });
      expect(await check("operateIndependentAwsConnector", 200, { ...ws, connectorId,
        body: JSON.stringify({ operation: "verify", expectedRevision: 1 }) })).toMatchObject({ data: { status: "connected" } });
      const route = { ...ws, connectorId };
      const detail = apiContract.inspectConnectorGovernance.responses[200].parse(await check("inspectConnectorGovernance", 200, route)).data;
      const grant = apiContract.createConnectorGrant.responses[201].parse(await check("createConnectorGrant", 201, { ...route, body: JSON.stringify({
        expectedRevision: detail.revision, principalId: "user-alex", target: detail.targets[0], expiresAt: Date.parse(timestamp) + 60000,
        authorisation: { kind: "delegation", purposes: ["interactive"] }
      }) })).data;
      await check("revokeConnectorGrant", 200, { ...route, grantId: grant.grants[0]!.id, body: JSON.stringify({ expectedRevision: grant.revision }) });
      await check("revokeConnectorCredential", 200, { ...route, body: JSON.stringify({ expectedRevision: 2 }) });
      expect(await check("operateIndependentAwsConnector", 200, { ...ws, connectorId,
        body: JSON.stringify({ operation: "disable", expectedRevision: 3 }) })).toMatchObject({ data: { status: "disabled" } });
    });

    it("exercises guided AWS setup and protected disclosure through both shared transports",async () => {
      const org = session(await send("login",{ body: JSON.stringify({ email: "olivia@example.test",password: demoPassword }) }));
      const member = session(await send("login",{ body: JSON.stringify({ email: "alex@example.test",password: demoPassword }) }));
      const command = { accountId: "012345678901",partition: "aws",accessProfile: "lambda-cloudwatch-readonly-v1",
        enabledRegions: ["af-south-1","us-east-1"],stackRegion: "eu-west-1",operationId: "guided-transport-coverage" };
      await check("listManagedAwsSetups",403,member);
      await check("createManagedAwsSetup",400,{ ...org,body: JSON.stringify({ ...command,externalId: "caller-selected" }) });
      const created = apiContract.createManagedAwsSetup.responses[201].parse(await check("createManagedAwsSetup",201,
        { ...org,body: JSON.stringify(command) })).data;
      expect(created).toMatchObject({ mode: "simulated",status: "pending_setup",progress: "template_ready" });
      const connectorId = created.id, expectedRevision = created.setupRevision;
      const route = { ...org,connectorId,body: JSON.stringify({ expectedRevision }) };
      const list = await check("listManagedAwsSetups",200,org);
      const status = await check("inspectManagedAwsSetup",200,{ ...org,connectorId });
      expect(list).toMatchObject({ data: { items: [{ id: connectorId }] } });
      expect(status).toMatchObject({ data: created });
      await check("readManagedAwsParameters",409,route);
      const { data: template } = apiContract.readManagedAwsTemplate.responses[200].parse(await check("readManagedAwsTemplate",200,route));
      await check("readManagedAwsParameters",403,{ ...route,...member });
      const { data: parameters } = apiContract.readManagedAwsParameters.responses[200].parse(await check("readManagedAwsParameters",200,route));
      expect(parameters.digest).toBe(template.digest);
      expect(JSON.stringify([created,list,status,template])).not.toContain(parameters.externalId);
      const { data: acknowledged } = apiContract.changeManagedAwsSetup.responses[200].parse(await check("changeManagedAwsSetup",200,
        { ...route,body: JSON.stringify({ operation: "acknowledge",expectedRevision }) }));
      expect(acknowledged).toMatchObject({ status: "pending_setup",progress: "awaiting_verification" });
      await check("readManagedAwsParameters",409,route);
      await check("operateManagedAwsConnector",404,{ ...route,body: JSON.stringify({ operation: "verify",expectedRevision: 1 }) });
    });

    async function configureWebhookScout() {
      const login = async (name: string) => session(await checkResponse("login", 200, { body: JSON.stringify({ email: name + "@example.test", password: demoPassword }) }));
      await check("simulateTriggerWebhook", 401, { body: "{}" });
      await check("loadDemoScenario", 204, { ...await login("olivia"), id: "lambda-investigation", useCurrentControlPin: true });
      const owner = await login("daniel");
      await check("addMember", 201, { ...owner, body: JSON.stringify({ email: "olivia@example.test", role: "editor" }) });
      const issuer = { ...await login("olivia"), connectorId: "connector-northstar-aws" };
      let access = apiContract.inspectConnectorGovernance.responses[200].parse(await check("inspectConnectorGovernance", 200, issuer)).data;
      const expiresAt = Date.parse(timestamp) + 60_000;
      const profile = "agent-lambda-investigator";
      for (const target of access.targets.filter(t => t.providerResourceId.endsWith(":checkout"))) {
        access = apiContract.createConnectorGrant.responses[201].parse(await check("createConnectorGrant", 201, { ...issuer, body: JSON.stringify({
          expectedRevision: access.revision, target, principalId: "user-daniel", expiresAt,
          authorisation: { kind: "background-consent", agentProfileId: profile, agentProfileVersionId: profile + "-v2", selectionRevision: 0, delegationId: null }
        }) })).data;
      }
      const { generation, choices } = apiContract.getTriggerOptions.responses[200].parse(await check("getTriggerOptions", 200, owner)).data;
      const { agentProfileId, agentProfileVersionId, selectionRevision, consentIds } = choices[0]!;
      const input = { agentProfileId, agentProfileVersionId, selectionRevision, consentIds, investigation: { question: "How many errors did checkout observe in the last 15 minutes?" },
        schedule: { kind: "webhook" } };
      const invalidInput = { ...input, investigation: { question: "\u0001".repeat(800) } };
      await check("createTrigger", 400, { ...owner, body: JSON.stringify({ generation, input: invalidInput }) });
      const created = apiContract.createTrigger.responses[201].parse(await check("createTrigger", 201, { ...owner, body: JSON.stringify({ generation, input }) })).data;
      const route = { ...owner, triggerId: created.id };
      const scout = { expectedVersion: 0, triggerVersion: created.version, generation, policy: { metric: "verified-minutes", unit: "Minutes",
        lookbackMinutes: 15, minSamples: 1, baseline: null, rule: { id: "coverage", kind: "threshold", comparator: "gt", threshold: 0 } } };
      await check("configureScout", 400, { ...route, body: JSON.stringify({ ...scout, value: 99 }) });
      await check("configureScout", 201, { ...route, body: JSON.stringify(scout) });
      await check("configureScout", 409, { ...route, body: JSON.stringify(scout) });
      return { login, issuer, access, expiresAt, generation, input, invalidInput, created, route, scout };
    }

    it("shares task lifecycle, CSRF, deduplication and protected evidence across transports", async () => {
      const f = await configureWebhookScout();
      const configuration = { name: "Checkout task", instructions: "Review checkout configuration.",
        trigger: { ...f.input, investigation: { question: "What is the configuration of checkout?" } },
        condition: { kind: "unconditional" }, notificationPolicy: { kind: "none" }, stopRule: { kind: "schedule" },
        requestedBudgets: { maxSteps: 20, maxToolInvocations: 5, maxDurationMs: 15_000, maxRetries: 0 } };
      const reviewed = { generation: f.generation, configuration };
      const confirmed = { ...reviewed, confirmed: true, activate: false, operationId: "checkout-task" };
      const recovery = { ...f.route, operationId: confirmed.operationId };
      expect(await check("recoverTaskCreation", 200, recovery)).toEqual({ data: null });
      const choices = apiContract.getTaskOptions.responses[200].parse(await check("getTaskOptions", 200, f.route)).data;
      expect(choices.choices).toEqual(expect.arrayContaining([expect.objectContaining({ agentProfileId: f.input.agentProfileId,
        region: "eu-west-1", connectorId: "connector-northstar-aws" })]));
      const review = apiContract.reviewTask.responses[200].parse(await check("reviewTask", 200, { ...f.route, body: JSON.stringify(reviewed) })).data;
      expect(review.executionInput).toEqual({ agentProfileId: f.input.agentProfileId,
        investigation: { ...configuration.trigger.investigation, taskInstructions: configuration.instructions } });
      await check("createTask", 403, { cookie: f.route.cookie, body: JSON.stringify(confirmed) });
      await check("createTask", 400, { ...f.route, body: JSON.stringify({ ...confirmed, confirmed: false }) });
      const create = { ...f.route, body: JSON.stringify(confirmed) };
      const made = apiContract.createTask.responses[201].parse(await check("createTask", 201, create)).data;
      expect(made.task.status).toBe("draft");
      expect(await check("createTask", 201, create)).toEqual({ data: made });
      expect(await check("recoverTaskCreation", 200, recovery)).toEqual({ data: made });
      expect(await check("recoverTaskCreation", 200, { ...await f.login("olivia"), operationId: confirmed.operationId })).toEqual({ data: null });
      await check("createTask", 409, { ...f.route, body: JSON.stringify({ ...confirmed, activate: true }) });
      expect(await check("listTasks", 200, f.route)).toMatchObject({ data: [{ id: made.task.id }] });
      const route = { ...f.route, taskId: made.task.id };
      const read = async () => apiContract.getTask.responses[200].parse(await check("getTask", 200, route)).data;
      const pre = (t: Awaited<ReturnType<typeof read>>) => ({ generation: t.generation, expectedRevision: t.revision, expectedVersionId: t.currentVersionId });
      await check("versionTask", 200, { ...route, body: JSON.stringify({ ...pre(await read()), confirmed: true,
        configuration: { ...configuration, name: "Reviewed checkout task" } }) });
      const draft = await read();
      expect(draft.version).toMatchObject({ ordinal: 2, triggerVersion: 2 });
      await check("listTaskVersions", 200, route);
      await check("changeTaskLifecycle", 200, { ...route, body: JSON.stringify({ ...pre(draft), action: "resume" }) });
      const active = await read();
      const replayed = await check("createTask", 201, create);
      expect(replayed).toMatchObject({ data: { task: { id: made.task.id, triggerId: made.task.triggerId, status: "active" }, versionId: made.versionId } });
      expect(await check("recoverTaskCreation", 200, recovery)).toEqual(replayed);
      await check("createTask", 409, { ...f.route, body: JSON.stringify({ ...confirmed, activate: true }) });
      const event = { ...route, body: JSON.stringify({ ...pre(active), triggerId: active.triggerId, triggerVersion: 2, eventId: "checkout-updated" }) };
      await check("simulateTriggerWebhook", 404, { ...route, triggerId: active.triggerId, body: JSON.stringify({
        generation: active.generation, triggerId: active.triggerId, version: 2, eventId: "bypass" }) });
      const first = await check("simulateTaskWebhook", 202, event);
      expect(await check("simulateTaskWebhook", 202, event)).toEqual(first);
      const history = async () => apiContract.listTaskRuns.responses[200].parse(await check("listTaskRuns", 200, route)).data;
      await vi.waitFor(async () => expect(await history()).toMatchObject([{ status: "succeeded", conditionVerdict: null }]));
      const [run] = await history();
      expect(await check("getRunQuestion", 200, { ...route, executionId: run!.executionId! })).toEqual({ data: review.executionInput.investigation });
      const result = apiContract.getInvestigationResult.responses[200].parse(await check("getInvestigationResult", 200, { ...route, executionId: run!.executionId! })).data;
      expect(result.mode).toBe(mode === "mock" ? "browser-replay" : "simulated-graph");
      if (mode === "mock") expect(result.evidence).toEqual([]);
      await check("getTask", 404, { ...await f.login("olivia"), taskId: made.task.id });
      const grant = f.access.grants.find(g => g.id === f.input.consentIds[0])!;
      await check("revokeConnectorGrant", 200, { ...f.issuer, grantId: grant.id, body: JSON.stringify({ expectedRevision: f.access.revision }) });
      await check("runTaskNow", 404, { ...route, body: JSON.stringify({ ...pre(await read()), operationId: "after-revocation" }) });
      expect(await read()).toMatchObject({ status: "blocked", version: null });
      expect(await history()).toEqual([]);
    });

    it("binds the interaction destination to the authenticated owner, eligible profile and current generation", async () => {
      const { route, issuer, login, generation } = await configureWebhookScout();
      const origin = { agentProfileId: "agent-lambda-investigator", generation };
      const body = JSON.stringify({ origin });
      expect(await check("getInteractionDestination", 200, route)).toEqual({ data: null });
      await check("createNotificationConversation", 409, { ...route, body: JSON.stringify({ origin: { ...origin, generation: generation + 1 } }) });
      await check("createNotificationConversation", 404, { ...route, body: JSON.stringify({ origin: { ...origin, agentProfileId: "missing" } }) });
      const { data } = apiContract.createNotificationConversation.responses[201].parse(await check("createNotificationConversation", 201, { ...route, body }));
      expect(data).toMatchObject({ origin, ownerId: "user-daniel" });
      expect(await check("createNotificationConversation", 201, { ...route, body })).toEqual({ data });
      expect(await check("getInteractionDestination", 200, route)).toEqual({ data });
      expect(await check("getInteractionDestination", 200, issuer)).toEqual({ data: null });
      await check("listConversationNotifications", 404, { ...issuer, conversationId: data.id });
      await check("getInteractionDestination", 404, await login("taylor"));
      await check("deleteNotificationConversation", 200, { ...route, conversationId: data.id });
      expect(await check("getInteractionDestination", 200, route)).toEqual({ data: null });
      await check("listConversationNotifications", 404, { ...route, conversationId: data.id });
    });

    it("shares private notification routes, CSRF and destination deletion across transports", async () => {
      const actor = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "daniel@example.test", password: demoPassword }) }));
      expect(await check("listTaskNotifications", 200, actor)).toEqual({ data: { items: [], next: null, unread: 0 } });
      await check("listTaskNotifications", 400, { ...actor, query: "?unread=invalid" });
      await check("getTaskNotification", 404, { ...actor, notificationId: "unknown-notification" });
      await check("markTaskNotificationRead", 403, { cookie: actor.cookie, body: "{}" });
      await check("markTaskNotificationRead", 404, { ...actor, body: "{}" });
      await check("createNotificationConversation", 403, { cookie: actor.cookie, body: "{}" });
      const { data: destination } = apiContract.createNotificationConversation.responses[201].parse(
        await check("createNotificationConversation", 201, { ...actor, body: "{}" }));
      const route = { ...actor, conversationId: destination.id };
      expect(await check("listConversationNotifications", 200, route)).toEqual({ data: { items: [], next: null } });
      await check("deleteNotificationConversation", 403, { cookie: actor.cookie, conversationId: destination.id });
      await check("deleteNotificationConversation", 200, route);
      await check("listConversationNotifications", 404, route);
    });

    if (mode === "simulated") it.each(["execution observation", "destination consent"] as const)(
      "redacts an Insights reference after %s loss at serialization", async loss => {
      timestamp = "2026-01-01T00:14:59.900Z";
      const { issuer, access, expiresAt, generation, input, route } = await configureWebhookScout();
      const profile = "agent-lambda-scout";
      const binding = {agentProfileId:profile, agentProfileVersionId:profile + "-v2", selectionRevision:0};
      const target = access.targets.find(t => t.providerResourceId.endsWith(":checkout") && t.capability === "cloudwatch:metrics")!;
      const consent = apiContract.createConnectorGrant.responses[201].parse(await check("createConnectorGrant", 201, {...issuer,
        body:JSON.stringify({expectedRevision:access.revision, principalId:"user-daniel", target, expiresAt:expiresAt + 60000,
          authorisation:{kind:"background-consent", ...binding, delegationId:null}})})).data;
      const at = "2026-01-01T00:15:00.000Z";
      const created = apiContract.createTrigger.responses[201].parse(await check("createTrigger", 201, {...route,
        body:JSON.stringify({generation, input:{...binding, consentIds:[consent.grants.at(-1)!.id], schedule:{kind:"once",at},
          monitoring:{signal:"Errors",periodSeconds:60,lookbackMinutes:15}}})})).data;
      const scoped = {...route, triggerId:created.id, query:"?scope=current"};
      const { agentProfileId, agentProfileVersionId, consentIds, selectionRevision } = input;
      await check("configureScout", 201, {...route, triggerId:created.id, body:JSON.stringify({generation, triggerVersion:1, expectedVersion:0,
        destination:{agentProfileId,agentProfileVersionId,consentIds,selectionRevision},
        policy:{metric:"Errors",unit:"Count",lookbackMinutes:15,minSamples:1,baseline:null,
          rule:{id:"limit",kind:"threshold",comparator:"gt",threshold:-1}}})});
      timestamp = at;
      const schema = apiContract.inspectScout.responses[200];
      const inspect = async () => schema.parse(await check("inspectScout", 200, scoped)).data;
      await vi.waitFor(async () => expect((await inspect()).handoffs?.[0]?.executionStatus).toBe("succeeded"), {timeout:5000});
      const before = await inspect(), id = before.handoffs![0]!.executionId!;
      expect(before.reports!.filter(r => r.investigations.includes(id)).map(r => r.cadence)).toEqual(["daily","weekly"]);
      let available = true;
      const observe = InMemoryExecutionRepository.prototype.observe;
      const proof = vi.spyOn(InMemoryExecutionRepository.prototype, "observe").mockImplementation(function (
        this: InMemoryExecutionRepository, scope, after, guard) {
        return scope.id === id && !available ? null : observe.call(this, scope, after, guard);
      });
      const parse = schema.parse.bind(schema);
      const boundary = vi.spyOn(schema, "parse").mockImplementationOnce((...args) => {
        const validated = parse(...args);
        expect(validated.data.handoffs?.[0]?.executionId).toBe(id);
        if (loss === "destination consent") timestamp = new Date(expiresAt).toISOString();
        else available = false;
        return validated;
      });
      try {
        const final = await inspect();
        expect(final.readings).toEqual(before.readings);
        expect(final.handoffs).toMatchObject([{state:"unavailable",executionId:null,executionStatus:null}]);
        expect(JSON.stringify(final)).not.toContain(id);
        expect(JSON.stringify(await inspect())).not.toContain(id);
        if (loss === "execution observation") {
          available = true;
          expect((await inspect()).handoffs).toEqual(before.handoffs);
        }
      } finally { boundary.mockRestore(); proof.mockRestore(); }
    });

    it.each(["getTrigger", "inspectScout"] as const)("authenticates simulated webhooks and withholds %s at final disclosure", async operation => {
      const { login, expiresAt, generation, input, invalidInput, created, route } = await configureWebhookScout();
      expect(await check("inspectScout", 200, route)).toMatchObject({ data: { status: mode === "mock" ? "native-evidence-unavailable" : "active", readings: [], intents: [] } });
      await check("inspectScout", 404, { ...await login("alex"), triggerId: created.id });
      await check("versionTrigger", 400, { ...route, body: JSON.stringify({ expectedRevision: created.revision, generation, input: invalidInput }) });
      await check("versionTrigger", 200, { ...route, body: JSON.stringify({ expectedRevision: created.revision, generation, input }) });
      await check("versionTrigger", 409, { ...route, body: JSON.stringify({ expectedRevision: created.revision, generation, input }) });
      await check("getTrigger", 404, { ...await login("alex"), triggerId: created.id });
      await check("listTriggerOccurrences", 200, route);
      const schema = apiContract[operation].responses[200], parse = schema.parse.bind(schema);
      const boundary = vi.spyOn(schema, "parse").mockImplementationOnce((...args) => {
        const result = parse(...args); timestamp = new Date(expiresAt).toISOString(); return result;
      });
      try { await check(operation, 404, route); expect(boundary).toHaveBeenCalledOnce(); }
      finally { boundary.mockRestore(); }
      expect(await check("getTrigger", 200, route)).toMatchObject({ data: { input: null } });
      await check("inspectScout", 404, route);
    });

    it("inspects only current Scout records following explicit background consent replacement", async () => {
      timestamp = "2026-01-01T00:15:00.000Z";
      const { issuer, access, generation, input, created, route, scout, expiresAt } = await configureWebhookScout();
      const currentRoute = { ...route, query: "?scope=current" };
      await check("inspectScout", 400, { ...route, query: "?scope=unknown" });
      const inspect = async () => apiContract.inspectScout.responses[200].parse(await check("inspectScout", 200, currentRoute)).data;
      const observe = async (version: number) => {
        if (mode === "simulated") {
          await check("simulateTriggerWebhook", 202, { ...route, body: JSON.stringify({ generation, triggerId: created.id, version, eventId: "sample-" + version }) });
          await vi.waitFor(async () => expect((await inspect()).intents).toHaveLength(1));
        }
        return inspect();
      };
      const first = await observe(1), old = access.grants[0]!;
      const revoked = apiContract.revokeConnectorGrant.responses[200].parse(await check("revokeConnectorGrant", 200,
        { ...issuer, grantId: old.id, body: JSON.stringify({ expectedRevision: access.revision }) })).data;
      await check("inspectScout", 404, route);
      await check("inspectScout", 404, currentRoute);
      const renewed = apiContract.createConnectorGrant.responses[201].parse(await check("createConnectorGrant", 201, { ...issuer,
        body: JSON.stringify({ expectedRevision: revoked.revision, target: old.target, principalId: old.principalId,
          authorisation: old.authorisation, expiresAt: old.expiresAt }) })).data;
      const receipt = apiContract.getTrigger.responses[200].parse(await check("getTrigger", 200, route)).data;
      await check("versionTrigger", 200, { ...route, body: JSON.stringify({ expectedRevision: receipt.revision, generation,
        input: { ...input, consentIds: input.consentIds.map(id => id === old.id ? renewed.grants.at(-1)!.id : id) } }) });
      await check("configureScout", 201, { ...route, body: JSON.stringify({ ...scout, expectedVersion: 1, triggerVersion: 2 }) });
      expect(await inspect()).toMatchObject({ latestMeasurement: null, readings: [], episodes: [], intents: [] });
      const second = await observe(2);
      expect(second.versions.map(v => v.version)).toEqual([2]);
      if (mode === "simulated") {
        expect(second.latestAttempt).toMatchObject({ status: "succeeded", triggerVersion: 2 });
        expect(second.latestMeasurement).toMatchObject({ version: 2, value: 15, complete: true });
        expect(second.episodes).toMatchObject([{ version: 2, state: "open" }]);
        expect(second.investigationIntents).toMatchObject([{ version: 2, executionId: second.latestAttempt!.executionId }]);
        const prior = first.latestMeasurement!;
        for (const id of [prior.id, prior.executionId, prior.occurrenceId, ...prior.refs, first.episodes[0]!.id, first.intents[0]!.id])
          expect(JSON.stringify(second)).not.toContain(id);
      } else expect(second).toMatchObject({ status: "native-evidence-unavailable", latestAttempt: null, intents: [] });
      await check("inspectScout", 404, route);
      const schema = apiContract.inspectScout.responses[200], parse = schema.parse.bind(schema);
      const boundary = vi.spyOn(schema, "parse").mockImplementationOnce((...args) => {
        const result = parse(...args); timestamp = new Date(expiresAt).toISOString(); return result;
      });
      try { await check("inspectScout", 404, currentRoute); expect(boundary).toHaveBeenCalledOnce(); }
      finally { boundary.mockRestore(); }
    });

    it("enforces artifact permissions and final disclosure for every lifecycle operation", async () => {
      const login = async (name: string) => session(await checkResponse("login", 200, { body: JSON.stringify({ email: name + "@example.test", password: demoPassword }) }));
      const names = ["listArtifacts","inspectArtifact","listArtifactVersions","readArtifactVersion"] as const;
      for (const name of names) await check(name, 401);
      await check("captureArtifact", 401, { body:"{}" });
      await check("exportArtifactVersion", 401, { body:"{}" });
      await check("archiveArtifact", 401, { body:"{}" });
      await check("loadDemoScenario", 204, { ...await login("olivia"), id:"lambda-investigation", useCurrentControlPin: true });
      const member = await login("daniel"), other = await login("alex");
      const { generation } = apiContract.getTriggerOptions.responses[200].parse(await check("getTriggerOptions",200,member)).data;
      const execution = apiContract.startInvestigation.responses[202].parse(await check("startInvestigation",202,{ ...member,
        body: JSON.stringify({ agentProfileId:"agent-lambda-investigator", investigation:{ question:"What is the configuration of checkout?" } }) })).data;
      const input = { generation, source:{ kind:"lambda-investigation", executionId:execution.executionId }, idempotencyKey:"artifact-test" };
      const body = JSON.stringify(input);
      await check("captureArtifact",403,{ cookie:member.cookie,body });
      await check("captureArtifact",400,{ ...member,body:JSON.stringify({ ...input, provenance:{}, content:"untrusted" }) });
      await check("captureArtifact",404,{ ...member,body:JSON.stringify({ ...input,generation:generation+1 }) });
      await check("captureArtifact",404,{ ...other,body });
      const receipt = apiContract.captureArtifact.responses[201].parse(await check("captureArtifact",201,{ ...member,body })).data;
      expect(await check("captureArtifact",201,{ ...member,body })).toEqual({ data: receipt });
      const route = { ...member, artifactId:receipt.artifactId };
      const exact = apiContract.readArtifactVersion.responses[200].parse(await check("readArtifactVersion",200,route)).data;
      expect(exact.version.mode).toBe(mode === "mock" ? "browser-replay" : "simulated-graph");
      expect(exact.provenance.source).toEqual(input.source);
      const downloadRoute = { ...route, body: JSON.stringify({ format: "json", generation }) };
      const exported = apiContract.exportArtifactVersion.responses[200].parse(await check("exportArtifactVersion",200,downloadRoute)).data;
      expect(JSON.parse(exported.text)).toMatchObject({ version: 1, digest: exact.version.digest, content: exact.content, provenance: exact.provenance });
      expect(await check("exportArtifactVersion",200,downloadRoute)).toEqual({ data: exported });
      await check("exportArtifactVersion",404,{ ...downloadRoute, ...other });
      await check("exportArtifactVersion",404,{ ...downloadRoute, id:"workspace-cloud" });
      await check("exportArtifactVersion",400,{ ...downloadRoute, version:"-1" });
      await check("exportArtifactVersion",400,{ ...downloadRoute, artifactId:"invalid" });
      await check("exportArtifactVersion",400,{ ...downloadRoute, body:JSON.stringify({ format:"pdf", generation }) });
      await check("exportArtifactVersion",404,{ ...downloadRoute, body:JSON.stringify({ format:"csv", generation:generation+1 }) });
      const metadata = apiContract.inspectArtifact.responses[200].parse(await check("inspectArtifact",200,route)).data;
      expect(apiContract.listArtifactVersions.responses[200].parse(await check("listArtifactVersions",200,route)).data).toEqual([exact.version]);
      for (const name of names.slice(1)) await check(name,404,{ ...route,...other });
      expect(await check("listArtifacts",200,other)).toEqual({ data:{ items:[],next:null } });
      await check("archiveArtifact",403,{ cookie:member.cookie,artifactId:receipt.artifactId,body:"{}" });
      await check("archiveArtifact",200,{ ...route, body:JSON.stringify({ generation,expectedRevision:metadata.revision }) });
      await check("captureArtifact",409,{ ...member,body });
      await check("readArtifactVersion",200,route);
      expect(await check("exportArtifactVersion",200,downloadRoute)).toEqual({ data: exported });
      for (const operation of ["listArtifacts", "inspectArtifact", "listArtifactVersions", "readArtifactVersion", "exportArtifactVersion"] as const) {
        const response = apiContract[operation].responses[200], parse = response.parse.bind(response);
        const original = InMemoryExecutionRepository.prototype.protectedResult;
        let allowed = true;
        const proof = vi.spyOn(InMemoryExecutionRepository.prototype,"protectedResult").mockImplementation(function (
          this: InMemoryExecutionRepository, scope, guard) { return allowed ? original.call(this, scope, guard) : null; });
        const boundary = vi.spyOn(response, "parse").mockImplementationOnce(raw => {
          const validated = parse(raw); allowed = false; return validated;
        });
        try {
          const withheld = await check(operation,404,operation === "exportArtifactVersion" ? downloadRoute : route);
          expect(JSON.stringify(withheld)).not.toContain(receipt.artifactId);
          expect(JSON.stringify(withheld)).not.toContain(exact.version.digest);
          expect(boundary).toHaveBeenCalledOnce();
        } finally { boundary.mockRestore(); proof.mockRestore(); }
      }
      // Expire the initiating session after successful response validation, before the actual serializer.
      const schema = apiContract.readArtifactVersion.responses[200], parse = schema.parse.bind(schema);
      const boundary = vi.spyOn(schema,"parse").mockImplementationOnce((...args) => {
        const result = parse(...args); timestamp = new Date(Date.parse(timestamp) + 86400000).toISOString(); return result;
      });
      try { await check("readArtifactVersion",401,route); expect(boundary).toHaveBeenCalledOnce(); }
      finally { boundary.mockRestore(); }
      await check("exportArtifactVersion",401,downloadRoute);
    });

    it("covers every contract operation and verifies health mode", async () => {
      const coverage = [
        "captureArtifact", "listArtifacts", "inspectArtifact", "listArtifactVersions", "readArtifactVersion", "exportArtifactVersion", "archiveArtifact",
        "configureScout", "inspectScout",
        "listTriggers", "getTriggerOptions", "createTrigger", "getTrigger", "versionTrigger", "changeTriggerLifecycle", "listTriggerOccurrences", "simulateTriggerWebhook",
        "getTaskOptions", "recoverTaskCreation", "listTasks", "reviewTask", "createTask", "getTask", "listTaskVersions", "versionTask", "changeTaskLifecycle", "runTaskNow", "listTaskRuns", "simulateTaskWebhook",
        "reviewTaskBackground", "confirmTaskBackground", "revokeTaskBackground",
        "listTaskNotifications", "getTaskNotification", "markTaskNotificationRead", "getInteractionDestination", "createNotificationConversation", "listConversationNotifications", "deleteNotificationConversation",
        "listAgentDatasets", "createAgentDataset", "listAgentDatasetVersions", "createAgentDatasetVersion", "submitAgentEvaluation", "listAgentEvaluations", "getAgentEvaluation", "compareAgentEvaluations",
        "health", "login", "logout", "currentUser", "changePassword", "listAgents", "getAgent", "createAgent", "resetDemo",
        "listWorkspaces", "createWorkspace", "getWorkspace", "updateWorkspace", "archiveWorkspace",
        "listMembers", "addMember", "updateMember", "removeMember",
        "listUsers", "getUser", "updateUser", "revokeUserSessions", "resetUserCredentials",
        "getPermissions", "listResourceGrants", "createResourceGrant", "deleteResourceGrant", "evaluatePermission",
        "startAgentRun","listAgentRuns","readExecutionTrace","readRunEvents","getRunQuestion","cancelAgentRun","getJiraTaskResult","getMonitoringResult","getRepositoryInvestigation",
        "startKnowledgeQuestion", "getKnowledgeAnswer", "startInvestigation", "getInvestigationResult", "governanceOverview", "listAuditEvents", "getAuditEvent", "changeScenarioLab", "listDemoScenarios", "loadDemoScenario", "getQaFixtureContext",
        "getOrganisationConnectorPolicy", "updateOrganisationConnectorPolicy",
        "getOrganisationPublicationPolicy", "updateOrganisationPublicationPolicy", "updateWorkspacePublicationPolicy",
        "listPublicationReviews", "submitPublicationReview", "requestPublicationChanges", "approvePublicationReview",
        "getProtectedPublicationProjection", "authorizePublicationReviewer", "revokePublicationReviewer",
        "publishReview", "listDocumentPublications", "archivePublication", "retryPublicationIndexing", "searchKnowledge", "getCitation",
        "getKnowledgeFreshness",
        "listEvaluationDatasets", "createEvaluationDataset", "listEvaluationDatasetVersions", "updateEvaluationDataset",
        "listEvaluationRuns", "runEvaluation",
        "listOrganisationConnectors", "createOrganisationConnector", "saveOrganisationConnectorShare",
        "listHumanApprovals", "getHumanApproval", "resolveHumanApproval",
        "listToolPolicies", "listJiraPolicyScopes", "listToolPolicyLifecycle", "retireToolPolicy", "createToolPolicy", "updateToolPolicy",
        "startSkillAuthoring", "getSkillAuthoring", "changeSkillAuthoring",
        "resourceLibrary", "changeResourceGroup", "assessMigration", "inspectMigration", "decideMigration",
        "listAgentTemplates", "getAgentTemplateVersion", "validateAgentTemplate",
        "getAgentCatalog", "getBindingOptions", "getProfileConfiguration", "validateAgentProfile", "publishAgentProfile", "changeAgentLifecycle", "publishAgentSkill", "selectPrivateSkill",
        "inspectConnectorGovernance", "createConnectorGrant", "revokeConnectorGrant", "revokeConnectorCredential",
        "listIndependentAwsConfigurations", "listManagedAwsConnectors",
        "createManagedAwsConnector",
        "inspectManagedAwsConnector",
        "operateManagedAwsConnector",
        "saveAwsWorkspaceShare",
        "discoverAwsConnectors",
        "createIndependentAwsConnector",
        "inspectIndependentAwsConnector",
        "operateIndependentAwsConnector",
        "listManagedAwsSetups", "createManagedAwsSetup", "inspectManagedAwsSetup", "changeManagedAwsSetup",
        "readManagedAwsTemplate", "readManagedAwsParameters",
        "listGitHubSetups", "createGitHubSetup", "inspectGitHubSetup", "operateGitHubSetup", "submitGitHubPat",
        "listAtlassianSetups", "operateAtlassianSetup",
        "listCollections", "createCollection", "getCollection", "updateCollection", "archiveCollection",
        "listDocuments", "createDocument", "getDocument", "saveDocument", "listDocumentRevisions", "restoreDocument", "archiveDocument",
        "listQuickNotes", "getQuickNote", "createQuickNote", "updateQuickNote", "archiveQuickNote", "promoteQuickNote",
        "listConnectors", "createConnector", "updateConnector", "testConnector", "disableConnector",
        "listSources", "getSource", "createSource", "updateSource", "previewSource", "syncSource", "listSourceSnapshots",
        "listIngestionJobs", "getIngestionJob", "getIngestionOutput", "runIngestionJob", "retryIngestionJob", "cancelIngestionJob",
        "listRefinementSessions", "createRefinementSession", "getRefinementSession", "answerRefinementQuestion",
        "assessRefinementEvidence", "generateRefinementDraft", "editRefinementDraft", "reviewRefinementDraft",
        "convertRefinementSession", "cancelRefinementSession"
      ] satisfies Operation[];
      expect(coverage.sort()).toEqual(Object.keys(apiContract).sort());
      for (const operation of ["reviewTaskBackground", "confirmTaskBackground", "revokeTaskBackground"] as const) {
        await check(operation, 404, { id: "workspace-checkout", taskId: "task-unavailable", body: "{}" });
      }
      await check("getRepositoryInvestigation", 401);
      await check("getProtectedPublicationProjection", 401, { id: "workspace-checkout", reviewId: "none" });
      const health = await check("health", 200);
      expect(health).toMatchObject({ status: "ok", mode });
      expect(health).not.toHaveProperty("qa");
      await check("listAgents", 200, { principal: owner });
      await check("getAgent", 200, { principal: owner });
      await check("createAgent", 201, { principal: owner, body: JSON.stringify({ name: "Coverage", archetype: "workflow" }) });
      await check("resetDemo", 204, { principal: owner, useCurrentControlPin: true });
      const loginResponse = await checkResponse("login", 200, {
        body: JSON.stringify({ email: "daniel@example.test", password: demoPassword })
      });
      expect(loginResponse.body).toMatchObject({ data: { user: { lastLoginAt: "2026-11-25T19:53:57.589Z" } } });
      const loggedIn = session(loginResponse);
      // Ordinary Simulated leaves the route unregistered. Ordinary Mock rejects it through the shared transport.
      const fixtureContext = await send("getQaFixtureContext", loggedIn);
      expect(fixtureContext.status).toBe(404);
      if (mode === "mock") expect(ApiError.parse(fixtureContext.body).code).toBe("NOT_FOUND");
      expect(await check("currentUser", 200, loggedIn)).toMatchObject({
        data: { lastLoginAt: "2026-11-25T19:53:57.589Z" }
      });
      const changed = session(await checkResponse("changePassword", 200, {
        ...loggedIn, body: JSON.stringify({ currentPassword: demoPassword, newPassword: "synthetic-new-password" })
      }));
      await check("logout", 204, { ...changed, body: "{}" });
      const admin = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "olivia@example.test", password: demoPassword })
      }));
      await check("listAtlassianSetups", 503, { ...admin, id: "workspace-checkout" });
      await check("operateAtlassianSetup", 503, { ...admin, id: "workspace-checkout",
        body: JSON.stringify({ operation: "create", operationId: "coverage-atlassian", profile: "jira" }) });
      await check("listGitHubSetups", 200, admin);
      const managedGitHub = apiContract.createGitHubSetup.responses[201].parse(await check("createGitHubSetup", 201, {
        ...admin, body: JSON.stringify({ operationId: "coverage-github-app", authentication: "github-installation" })
      })).data;
      await check("inspectGitHubSetup", 200, { ...admin, connectorId: managedGitHub.id });
      await check("operateGitHubSetup", 200, { ...admin, connectorId: managedGitHub.id, body: JSON.stringify({
        operation: "admit-app", setupRevision: managedGitHub.setupRevision, accessRevision: managedGitHub.accessRevision
      }) });
      const patOwner = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "maya@example.test", password: demoPassword })
      }));
      const patScope = { ...patOwner, query: "?workspaceId=workspace-checkout" };
      const personalGitHub = apiContract.createGitHubSetup.responses[201].parse(await check("createGitHubSetup", 201, {
        ...patScope, body: JSON.stringify({ operationId: "coverage-github-pat", authentication: "github-fine-grained-token",
          expiresAt: Date.parse(timestamp) + 600_000 })
      })).data;
      await check("submitGitHubPat", 200, { ...patScope, connectorId: personalGitHub.id, body: JSON.stringify({
        setupRevision: personalGitHub.setupRevision, accessRevision: personalGitHub.accessRevision, token: "github_pat_" + "fixture".repeat(5)
      }) });
      await check("listWorkspaces", 200, admin);
      const workspace = await check("createWorkspace", 201, {
        ...admin, body: JSON.stringify({ name: "Coverage workspace", description: "", type: "agent" })
      }) as { data: { id: string } };
      const context = { ...admin, id: workspace.data.id };
      await check("getWorkspace", 200, context);
      const library = apiContract.resourceLibrary.responses[200].parse(await check("resourceLibrary", 200, context)).data;
      const generation = library.generation;
      await check("changeResourceGroup", 200, { ...context, body: JSON.stringify({ operation: "create", generation, name: "Coverage", description: "", members: [] }) });
      const review = apiContract.assessMigration.responses[201].parse(await check("assessMigration", 201, { ...context,
        body: JSON.stringify({ generation, to: "independent", groupAction: "retain" }) })).data;
      const attempt = { ...context, planId: review.id };
      await check("inspectMigration", 200, attempt);
      await check("decideMigration", 200, { ...attempt, body: JSON.stringify({ generation, expectedRevision: review.revision, decision: "cancel" }) });
      await check("updateWorkspace", 200, { ...context, body: JSON.stringify({ name: "Updated workspace", description: "Updated" }) });
      await check("listMembers", 200, context);
      const added = await check("addMember", 201, { ...context, body: JSON.stringify({ email: "alex@example.test", role: "viewer" }) }) as
        { data: { membership: { id: string } } };
      await check("updateMember", 204, { ...context, memberId: added.data.membership.id, body: JSON.stringify({ role: "editor" }) });
      await check("removeMember", 204, { ...context, memberId: added.data.membership.id });
      await check("archiveWorkspace", 200, { ...context, body: "{}" });
      await check("listUsers", 200, admin);
      await check("getUser", 200, { ...admin, id: "user-alex" });
      await check("updateUser", 200, { ...admin, id: "user-alex", body: JSON.stringify({ displayName: "Alex Updated" }) });
      await check("revokeUserSessions", 204, { ...admin, id: "user-alex", body: "{}" });
      await check("resetUserCredentials", 200, { ...admin, id: "user-alex", body: "{}" });
      await check("governanceOverview", 200, admin);
      const events = await check("listAuditEvents", 200, admin) as { data: { items: { id: string }[] } };
      const event = events.data.items[0];
      if (!event) throw new Error("Expected an audit event");
      await check("getAuditEvent", 200, { ...admin, id: event.id });
      const workspaceOwner = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "daniel@example.test", password: "synthetic-new-password" })
      }));
      await check("getPermissions", 200, workspaceOwner);
      await check("listResourceGrants", 200, workspaceOwner);
      const grant = await check("createResourceGrant", 201, { ...workspaceOwner, body: JSON.stringify({
        resourceType: "agent", resourceId: "agent-lambda-investigator", subjectType: "user", subjectId: "user-jordan",
        actions: ["agent:read"], effect: "deny", expiresAt: null
      }) }) as { data: { id: string } };
      await check("evaluatePermission", 200, { ...workspaceOwner, body: JSON.stringify({
        userId: "user-jordan", resourceType: "agent", resourceId: "agent-lambda-investigator", action: "agent:read"
      }) });
      await check("deleteResourceGrant", 204, { ...workspaceOwner, grantId: grant.data.id });
      await check("listDemoScenarios", 200, admin);
      await check("loadDemoScenario", 204, { ...admin, id: "healthy", useCurrentControlPin: true });
    }, 30000);

    it("manages authorised knowledge drafts with immutable history and conflict detection", async () => {
      const maya = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "maya@example.test", password: demoPassword })
      }));
      const ctx = { ...maya, id: "workspace-checkout" };
      await check("listCollections", 401, { id: ctx.id });
      await check("createCollection", 400, { ...ctx, body: JSON.stringify({ name: "", description: "", tags: [] }) });
      const created = await check("createCollection", 201, { ...ctx,
        body: JSON.stringify({ name: "Runbooks", description: "", tags: ["ops"] }) }) as { data: { id: string } };
      const collectionId = created.data.id;
      const scoped = { ...ctx, collectionId };
      await check("listCollections", 200, ctx);
      await check("getCollection", 200, scoped);
      await check("updateCollection", 200, { ...scoped, body: JSON.stringify({ name: "Runbooks Updated", description: "", tags: [] }) });
      const filter = `?workspaceId=workspace-checkout&resourceType=knowledge-collection&resourceId=${encodeURIComponent(collectionId)}`;
      const activity = await check("listAuditEvents", 200, { ...maya, query: filter }) as {
        data: { total: number; items: { action: string; resourceId: string; resourceType: string; workspaceId: string }[] }
      };
      expect(activity.data.total).toBe(2);
      expect(activity.data.items.every((event) => event.resourceId === collectionId &&
        event.resourceType === "knowledge-collection" && event.workspaceId === "workspace-checkout")).toBe(true);
      expect(activity.data.items.map((event) => event.action)).toEqual(expect.arrayContaining([
        "knowledge-collection:create", "knowledge-collection:update"
      ]));
      const empty = await check("listAuditEvents", 200, { ...maya, query: `${filter}-missing` }) as { data: { total: number } };
      expect(empty.data.total).toBe(0);
      const jordan = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "jordan@example.test", password: demoPassword })
      }));
      await check("listAuditEvents", 403, { ...jordan, query: filter });
      const daniel = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "daniel@example.test", password: demoPassword })
      }));
      await check("listAuditEvents", 403, { ...daniel, query: filter });
      const documentInput = { collectionId, title: "Runbook", slug: "runbook", description: "", tags: [],
        markdown: "# First", changeSummary: "Initial draft" };
      const document = await check("createDocument", 201, { ...ctx, body: JSON.stringify(documentInput) }) as
        { data: { id: string; currentDraftRevisionId: string } };
      const doc = { ...ctx, documentId: document.data.id };
      await check("getDocument", 200, doc);
      await check("listDocuments", 200, ctx);
      const { collectionId: _collectionId, ...saveInput } = documentInput;
      const saved = await check("saveDocument", 200, { ...doc, body: JSON.stringify({
        ...saveInput, markdown: "# Second", expectedRevisionId: document.data.currentDraftRevisionId
      }) }) as { data: { currentDraftRevisionId: string } };
      await check("saveDocument", 409, { ...doc, body: JSON.stringify({
        ...saveInput, markdown: "Stale", expectedRevisionId: document.data.currentDraftRevisionId
      }) });
      const history = await check("listDocumentRevisions", 200, doc) as { data: { id: string; markdown: string }[] };
      expect(history.data.map((item) => item.markdown)).toEqual(["# First", "# Second"]);
      const restored = await check("restoreDocument", 200, { ...doc, body: JSON.stringify({
        expectedRevisionId: saved.data.currentDraftRevisionId, revisionId: history.data[0]?.id, changeSummary: "Restore"
      }) }) as { data: { currentDraftRevisionId: string } };
      expect((await check("listDocumentRevisions", 200, doc) as { data: { markdown: string }[] }).data.map((item) => item.markdown))
        .toEqual(["# First", "# Second", "# First"]);
      await check("archiveDocument", 200, { ...doc, body: JSON.stringify({ expectedRevisionId: restored.data.currentDraftRevisionId }) });
      await check("archiveCollection", 200, { ...scoped, body: "{}" });
      await check("getDocument", 404, { ...doc, id: "workspace-engineering" });
    });

    it("reviews and publishes immutable revisions with policy and reviewer revalidation", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email, password: demoPassword })
      }));
      const admin = await login("olivia@example.test");
      const maya = await login("maya@example.test");
      const sam = await login("sam@example.test");
      const ctx = { id: "workspace-checkout" };
      const doc = await check("createDocument", 201, { ...maya, ...ctx, body: JSON.stringify({
        collectionId: "collection-checkout", title: "Publication test", slug: "publication-test",
        description: "", tags: ["retrieval", "payments"], markdown: "# First", changeSummary: "Created"
      }) }) as { data: { id: string; currentDraftRevisionId: string } };
      const documentId = doc.data.id;
      const submitted = await check("submitPublicationReview", 201, { ...maya, ...ctx, documentId,
        body: JSON.stringify({ expectedRevisionId: doc.data.currentDraftRevisionId }) }) as
        { data: { id: string; version: number } };
      const review = { ...ctx, reviewId: submitted.data.id };
      await check("approvePublicationReview", 403, { ...sam, ...review, body: JSON.stringify({ expectedVersion: 1 }) });
      await check("approvePublicationReview", 200, { ...maya, ...review, body: JSON.stringify({ expectedVersion: 1 }) });
      await check("updateOrganisationPublicationPolicy", 200, { ...admin, body: JSON.stringify({
        requireIndependentReview: true, expectedRequireIndependentReview: false
      }) });
      await check("approvePublicationReview", 409, { ...maya, ...review, body: JSON.stringify({ expectedVersion: 3 }) });
      await check("listPublicationReviews", 403, { ...admin, ...ctx });
      await check("updateOrganisationPublicationPolicy", 200, { ...admin, body: JSON.stringify({
        requireIndependentReview: false, expectedRequireIndependentReview: true
      }) });
      const queue = await check("listPublicationReviews", 200, { ...maya, ...ctx }) as {
        data: { id: string; version: number; status: string; approvals: { invalidatedAt: string | null }[] }[]
      };
      expect(queue.data).toContainEqual(expect.objectContaining({ id: review.reviewId, status: "awaiting-review", version: 3,
        approvals: [expect.objectContaining({ invalidatedAt: expect.any(String) })] }));
      await check("publishReview", 409, { ...maya, ...review, body: JSON.stringify({ expectedVersion: 2 }) });
      const grantInput = { resourceType: "knowledge-document", resourceId: documentId, subjectType: "user", subjectId: "user-sam",
        actions: ["knowledge:publish"], effect: "allow", expiresAt: null };
      const grant = await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify(grantInput) }) as { data: { id: string } };
      await check("approvePublicationReview", 200, { ...sam, ...review, body: JSON.stringify({ expectedVersion: 3 }) });
      await check("deleteResourceGrant", 204, { ...maya, ...ctx, grantId: grant.data.id });
      await check("publishReview", 409, { ...maya, ...review, body: JSON.stringify({ expectedVersion: 4 }) });
      await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify(grantInput) });
      await check("approvePublicationReview", 200, { ...maya, ...review, body: JSON.stringify({ expectedVersion: 5 }) });
      await check("publishReview", 200, { ...maya, ...review, body: JSON.stringify({ expectedVersion: 6 }) });
      const firstSearch = await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "First", strategy: "lexical", topK: 10 }) }) as
        { data: { documentId: string; revisionId: string; chunkId: string; rerankScore: number | null;
          citation: { chunkId: string } }[];
          evidenceAvailability: { status: string; supportingChunkCount: number };
          diagnostics: { authorizedDocumentCount: number; eligibleChunkCount: number; matchedChunkCount: number;
            returnedResultCount: number; filtersApplied: boolean; rerankingApplied: boolean } };
      expect(firstSearch.data).toEqual(expect.arrayContaining([
        expect.objectContaining({ documentId, revisionId: doc.data.currentDraftRevisionId,
          citation: expect.objectContaining({ chunkId: expect.stringMatching(/^chunk-/) }) })
      ]));
      expect(firstSearch.evidenceAvailability).toEqual({ status: "available", supportingChunkCount: 1 });
      expect(firstSearch.diagnostics).toMatchObject({
        authorizedDocumentCount: 1, eligibleChunkCount: 1, matchedChunkCount: 1, returnedResultCount: 1,
        filtersApplied: false, rerankingApplied: false
      });
      const exactResult = firstSearch.data[0]!;
      const rerankDraft = await check("createDocument", 201, { ...maya, ...ctx, body: JSON.stringify({
        collectionId: "collection-checkout", title: "First retrieval handbook", slug: "first-retrieval-handbook",
        description: "", tags: ["retrieval", "payments"], markdown: "# Context\n\nFirst appears in this operations guide.",
        changeSummary: "Created"
      }) }) as { data: { id: string; currentDraftRevisionId: string } };
      const rerankReview = await check("submitPublicationReview", 201, { ...maya, ...ctx,
        documentId: rerankDraft.data.id, body: JSON.stringify({ expectedRevisionId: rerankDraft.data.currentDraftRevisionId })
      }) as { data: { id: string } };
      await check("approvePublicationReview", 200, { ...maya, ...ctx, reviewId: rerankReview.data.id,
        body: JSON.stringify({ expectedVersion: 1 }) });
      await check("publishReview", 200, { ...maya, ...ctx, reviewId: rerankReview.data.id,
        body: JSON.stringify({ expectedVersion: 2 }) });
      const filtered = await check("searchKnowledge", 200, { ...maya, ...ctx, body: JSON.stringify({
        query: "First", strategy: "lexical", topK: 10, collectionIds: ["collection-checkout"],
        tags: ["retrieval", "PAYMENTS"], rerank: true
      }) }) as typeof firstSearch;
      expect(filtered.data.length).toBeGreaterThan(1);
      expect(filtered.data[0]!.rerankScore).toBeGreaterThan(0);
      expect(filtered.data[0]!.documentId).toBe(rerankDraft.data.id);
      expect(filtered.diagnostics).toMatchObject({ filtersApplied: true, rerankingApplied: true });
      const repeated = await check("searchKnowledge", 200, { ...maya, ...ctx, body: JSON.stringify({
        query: "First", strategy: "lexical", topK: 10, collectionIds: ["collection-checkout"],
        tags: ["retrieval", "payments"], rerank: true
      }) }) as typeof firstSearch;
      expect(repeated.data.map((item) => [item.chunkId, item.rerankScore]))
        .toEqual(filtered.data.map((item) => [item.chunkId, item.rerankScore]));
      const insufficient = await check("searchKnowledge", 200, { ...maya, ...ctx, body: JSON.stringify({
        query: "First", strategy: "lexical", topK: 10, tags: ["not-a-document-tag"]
      }) }) as typeof firstSearch;
      expect(insufficient.data).toEqual([]);
      expect(insufficient.evidenceAvailability).toEqual({ status: "unavailable", supportingChunkCount: 0 });
      expect(insufficient.diagnostics).toMatchObject({
        authorizedDocumentCount: 0, eligibleChunkCount: 0, matchedChunkCount: 0, returnedResultCount: 0
      });
      const excludedCollection = await check("searchKnowledge", 200, { ...maya, ...ctx, body: JSON.stringify({
        query: "First", strategy: "lexical", topK: 10, collectionIds: ["unavailable-collection"]
      }) }) as typeof firstSearch;
      expect(excludedCollection.data).toEqual([]);
      expect(excludedCollection.diagnostics.authorizedDocumentCount).toBe(0);
      const exactCitation = await check("getCitation", 200, {
        ...maya, ...ctx, documentId, revisionId: exactResult.revisionId, chunkId: exactResult.chunkId
      }) as { data: { documentId: string; revisionId: string; chunkId: string } };
      expect(exactCitation.data).toMatchObject({
        documentId, revisionId: exactResult.revisionId, chunkId: exactResult.chunkId
      });
      const citationDeny = await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-document", resourceId: documentId, subjectType: "user", subjectId: "user-sam",
        actions: ["knowledge:read"], effect: "deny", expiresAt: null
      }) }) as { data: { id: string } };
      await check("getCitation", 404, {
        ...sam, ...ctx, documentId, revisionId: exactResult.revisionId, chunkId: exactResult.chunkId
      });
      const restrictedSearch = await check("searchKnowledge", 200, { ...sam, ...ctx, body: JSON.stringify({
        query: "First", strategy: "lexical", topK: 10
      }) }) as typeof firstSearch;
      expect(restrictedSearch.data.some((item) => item.documentId === documentId)).toBe(false);
      await check("deleteResourceGrant", 204, { ...maya, ...ctx, grantId: citationDeny.data.id });
      await check("getCitation", 404, {
        ...maya, ...ctx, documentId, revisionId: "restricted-or-missing", chunkId: "restricted-or-missing"
      });
      type ScoredResult = { documentId: string; lexicalScore: number | null; vectorScore: number | null; fusionScore: number | null };
      const vectorSearch = await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "First", strategy: "vector", topK: 10 }) }) as { data: ScoredResult[] };
      const vectorResult = vectorSearch.data.find((item) => item.documentId === documentId);
      expect(vectorResult).toMatchObject({ documentId, lexicalScore: null, fusionScore: null });
      expect(vectorResult!.vectorScore).toBeGreaterThan(0);
      const hybridSearch = await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "First", strategy: "hybrid", topK: 10 }) }) as { data: ScoredResult[] };
      const hybridResult = hybridSearch.data.find((item) => item.documentId === documentId);
      expect(hybridResult!.lexicalScore).toBeGreaterThan(0);
      expect(hybridResult!.vectorScore).toBeGreaterThan(0);
      expect(hybridResult!.fusionScore).toBeGreaterThan(0);
      await check("searchKnowledge", 200, { ...sam, ...ctx,
        body: JSON.stringify({ query: "First", strategy: "lexical", topK: 10 }) });
      const firstHistory = await check("listDocumentPublications", 200, { ...maya, ...ctx, documentId }) as
        { data: { id: string; revisionId: string; status: string }[] };
      expect(firstHistory.data).toMatchObject([{ revisionId: doc.data.currentDraftRevisionId, status: "published" }]);
      const edited = await check("saveDocument", 200, { ...maya, ...ctx, documentId, body: JSON.stringify({
        title: "Publication test", slug: "publication-test", description: "", tags: [], markdown: "# Second",
        changeSummary: "Edited", expectedRevisionId: doc.data.currentDraftRevisionId
      }) }) as { data: { currentDraftRevisionId: string } };
      const continuityAfterEdit = await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "First", strategy: "lexical", topK: 10 }) }) as
        { data: { documentId: string; revisionId: string }[] };
      expect(continuityAfterEdit.data).toContainEqual(expect.objectContaining({
        documentId, revisionId: doc.data.currentDraftRevisionId
      }));
      const second = await check("submitPublicationReview", 201, { ...maya, ...ctx, documentId,
        body: JSON.stringify({ expectedRevisionId: edited.data.currentDraftRevisionId }) }) as { data: { id: string } };
      const continuityInReview = await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "First", strategy: "lexical", topK: 10 }) }) as
        { data: { documentId: string; revisionId: string }[] };
      expect(continuityInReview.data).toContainEqual(expect.objectContaining({
        documentId, revisionId: doc.data.currentDraftRevisionId
      }));
      const secondReview = { ...ctx, reviewId: second.data.id };
      await check("requestPublicationChanges", 200, { ...sam, ...secondReview,
        body: JSON.stringify({ expectedVersion: 1, message: "Please revise" }) });
      const continuityAfterChanges = await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "First", strategy: "lexical", topK: 10 }) }) as
        { data: { documentId: string; revisionId: string }[] };
      expect(continuityAfterChanges.data).toContainEqual(expect.objectContaining({
        documentId, revisionId: doc.data.currentDraftRevisionId
      }));
      await check("approvePublicationReview", 409, { ...sam, ...secondReview, body: JSON.stringify({ expectedVersion: 2 }) });
      const third = await check("saveDocument", 200, { ...maya, ...ctx, documentId, body: JSON.stringify({
        title: "Publication test", slug: "publication-test", description: "", tags: [], markdown: "# Revised",
        changeSummary: "Revised", expectedRevisionId: edited.data.currentDraftRevisionId
      }) }) as { data: { currentDraftRevisionId: string } };
      const thirdSubmitted = await check("submitPublicationReview", 201, { ...maya, ...ctx, documentId,
        body: JSON.stringify({ expectedRevisionId: third.data.currentDraftRevisionId }) }) as { data: { id: string } };
      const thirdReview = { ...ctx, reviewId: thirdSubmitted.data.id };
      await check("approvePublicationReview", 200, { ...maya, ...thirdReview, body: JSON.stringify({ expectedVersion: 1 }) });
      const continuityAfterApproval = await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "First", strategy: "lexical", topK: 10 }) }) as
        { data: { documentId: string; revisionId: string }[] };
      expect(continuityAfterApproval.data).toContainEqual(expect.objectContaining({
        documentId, revisionId: doc.data.currentDraftRevisionId
      }));
      await check("publishReview", 200, { ...maya, ...thirdReview, body: JSON.stringify({ expectedVersion: 2 }) });
      const history = await check("listDocumentPublications", 200, { ...maya, ...ctx, documentId }) as
        { data: { id: string; revisionId: string; status: string }[] };
      expect(history.data.map((item) => item.status)).toEqual(["superseded", "published"]);
      await check("archivePublication", 204, { ...maya, ...ctx, documentId, publicationId: history.data[1]!.id, body: "{}" });
      expect(await check("getDocument", 200, { ...maya, ...ctx, documentId })).toMatchObject({ data: { publishedRevisionId: null } });
      const fourth = await check("saveDocument", 200, { ...maya, ...ctx, documentId, body: JSON.stringify({
        title: "Publication test", slug: "publication-test", description: "", tags: [], markdown: "# Fourth",
        changeSummary: "Edited", expectedRevisionId: third.data.currentDraftRevisionId
      }) }) as { data: { currentDraftRevisionId: string } };
      const fourthReview = await check("submitPublicationReview", 201, { ...maya, ...ctx, documentId,
        body: JSON.stringify({ expectedRevisionId: fourth.data.currentDraftRevisionId }) }) as { data: { id: string } };
      await check("approvePublicationReview", 200, { ...maya, ...ctx, reviewId: fourthReview.data.id,
        body: JSON.stringify({ expectedVersion: 1 }) });
      const fifth = await check("saveDocument", 200, { ...maya, ...ctx, documentId, body: JSON.stringify({
        title: "Publication test", slug: "publication-test", description: "", tags: [], markdown: "# Fifth",
        changeSummary: "Edited", expectedRevisionId: fourth.data.currentDraftRevisionId
      }) }) as { data: { currentDraftRevisionId: string } };
      await check("publishReview", 409, { ...maya, ...ctx, reviewId: fourthReview.data.id,
        body: JSON.stringify({ expectedVersion: 2 }) });
      const fifthReview = await check("submitPublicationReview", 201, { ...maya, ...ctx, documentId,
        body: JSON.stringify({ expectedRevisionId: fifth.data.currentDraftRevisionId }) }) as { data: { id: string } };
      await check("approvePublicationReview", 200, { ...maya, ...ctx, reviewId: fifthReview.data.id,
        body: JSON.stringify({ expectedVersion: 1 }) });
      await check("updateWorkspacePublicationPolicy", 200, { ...maya, ...ctx, body: JSON.stringify({
        policy: "require-independent-reviewer", expectedPolicy: "allow-owner-self-approval"
      }) });
      await check("publishReview", 409, { ...maya, ...ctx, reviewId: fifthReview.data.id,
        body: JSON.stringify({ expectedVersion: 2 }) });
      const audit = await check("listAuditEvents", 200, { ...admin, query: `?workspaceId=${ctx.id}&limit=100` }) as
        { data: { items: { action: string }[] } };
      expect(audit.data.items.map((item) => item.action)).toEqual(expect.arrayContaining([
        "publication:approval:invalidate", "publication:approve", "publication:publish", "publication:archive"
      ]));
    });

    it("invalidates a suspended reviewer and permits a different reviewer to reapprove", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email, password: demoPassword })
      }));
      const admin = await login("olivia@example.test");
      const maya = await login("maya@example.test");
      const sam = await login("sam@example.test");
      const alex = await login("alex@example.test");
      const ctx = { id: "workspace-checkout" };
      const document = await check("createDocument", 201, { ...maya, ...ctx, body: JSON.stringify({
        collectionId: "collection-checkout", title: "Suspended reviewer", slug: "suspended-reviewer",
        description: "", tags: [], markdown: "# Reviewer eligibility", changeSummary: "Created"
      }) }) as { data: { id: string; currentDraftRevisionId: string } };
      await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-document", resourceId: document.data.id, subjectType: "user", subjectId: "user-sam",
        actions: ["knowledge:publish"], effect: "allow", expiresAt: null
      }) });
      const review = await check("submitPublicationReview", 201, { ...maya, ...ctx, documentId: document.data.id,
        body: JSON.stringify({ expectedRevisionId: document.data.currentDraftRevisionId }) }) as
        { data: { id: string; version: number; revisionId: string } };
      const target = { ...ctx, reviewId: review.data.id };
      await check("approvePublicationReview", 200, { ...sam, ...target,
        body: JSON.stringify({ expectedVersion: review.data.version }) });
      await check("updateUser", 200, { ...admin, id: "user-sam", body: JSON.stringify({ status: "suspended" }) });
      await check("publishReview", 409, { ...maya, ...target, body: JSON.stringify({ expectedVersion: 2 }) });

      const queued = await check("listPublicationReviews", 200, { ...maya, ...ctx }) as {
        data: { id: string; version: number; status: string; revisionId: string;
          approvals: { reviewerId: string; invalidatedAt: string | null }[] }[]
      };
      expect(queued.data).toContainEqual(expect.objectContaining({
        id: review.data.id, version: 3, status: "awaiting-review", revisionId: review.data.revisionId,
        approvals: [expect.objectContaining({ reviewerId: "user-sam", invalidatedAt: expect.any(String) })]
      }));
      expect(await check("getDocument", 200, { ...maya, ...ctx, documentId: document.data.id }))
        .toMatchObject({ data: { currentDraftRevisionId: document.data.currentDraftRevisionId } });

      await check("addMember", 201, { ...maya, ...ctx,
        body: JSON.stringify({ email: "alex@example.test", role: "editor" }) });
      await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-document", resourceId: document.data.id, subjectType: "user", subjectId: "user-alex",
        actions: ["knowledge:publish"], effect: "allow", expiresAt: null
      }) });
      await check("approvePublicationReview", 200, { ...alex, ...target, body: JSON.stringify({ expectedVersion: 3 }) });
      await check("publishReview", 200, { ...maya, ...target, body: JSON.stringify({ expectedVersion: 4 }) });

      const published = await check("listPublicationReviews", 200, { ...maya, ...ctx }) as {
        data: { id: string; status: string; revisionId: string;
          approvals: { reviewerId: string; invalidatedAt: string | null }[] }[]
      };
      expect(published.data).toContainEqual(expect.objectContaining({
        id: review.data.id, status: "published", revisionId: review.data.revisionId,
        approvals: [
          expect.objectContaining({ reviewerId: "user-sam", invalidatedAt: expect.any(String) }),
          expect.objectContaining({ reviewerId: "user-alex", invalidatedAt: null })
        ]
      }));
      const audit = await check("listAuditEvents", 200, {
        ...admin, query: `?workspaceId=${ctx.id}&limit=100`
      }) as { data: { items: { action: string; actorId: string; resourceId: string }[] } };
      expect(audit.data.items).toContainEqual(expect.objectContaining({
        action: "publication:approval:invalidate", actorId: "user-maya", resourceId: review.data.id
      }));
    });

    it("keeps the previous indexed revision searchable until a replacement indexes successfully", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email, password: demoPassword })
      }));
      const admin = await login("olivia@example.test");
      await check("loadDemoScenario", 204, { ...admin, id: "indexing-failure", useCurrentControlPin: true });
      const maya = await login("maya@example.test");
      const ctx = { id: "workspace-checkout" };
      const firstDraft = await check("createDocument", 201, { ...maya, ...ctx, body: JSON.stringify({
        collectionId: "collection-checkout", title: "Index continuity", slug: "index-continuity",
        description: "", tags: [], markdown: "alpha searchable content", changeSummary: "Created"
      }) }) as { data: { id: string; currentDraftRevisionId: string } };
      const firstReview = await check("submitPublicationReview", 201, { ...maya, ...ctx, documentId: firstDraft.data.id,
        body: JSON.stringify({ expectedRevisionId: firstDraft.data.currentDraftRevisionId }) }) as { data: { id: string } };
      await check("approvePublicationReview", 200, { ...maya, ...ctx, reviewId: firstReview.data.id,
        body: JSON.stringify({ expectedVersion: 1 }) });
      await check("publishReview", 200, { ...maya, ...ctx, reviewId: firstReview.data.id,
        body: JSON.stringify({ expectedVersion: 2 }) });
      expect((await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "alpha", strategy: "lexical", topK: 10 }) }) as
        { data: { revisionId: string }[] }).data.map((item) => item.revisionId)).toContain(firstDraft.data.currentDraftRevisionId);

      const secondDraft = await check("saveDocument", 200, { ...maya, ...ctx, documentId: firstDraft.data.id,
        body: JSON.stringify({ title: "Index continuity", slug: "index-continuity", description: "", tags: [],
          markdown: "beta replacement content", changeSummary: "Replacement",
          expectedRevisionId: firstDraft.data.currentDraftRevisionId }) }) as { data: { currentDraftRevisionId: string } };
      const secondReview = await check("submitPublicationReview", 201, { ...maya, ...ctx, documentId: firstDraft.data.id,
        body: JSON.stringify({ expectedRevisionId: secondDraft.data.currentDraftRevisionId }) }) as { data: { id: string } };
      await check("approvePublicationReview", 200, { ...maya, ...ctx, reviewId: secondReview.data.id,
        body: JSON.stringify({ expectedVersion: 1 }) });
      await check("publishReview", 200, { ...maya, ...ctx, reviewId: secondReview.data.id,
        body: JSON.stringify({ expectedVersion: 2 }) });
      const failedHistory = await check("listDocumentPublications", 200, { ...maya, ...ctx, documentId: firstDraft.data.id }) as
        { data: { id: string; revisionId: string; indexingStatus: string; indexingAttempt: number }[] };
      const failed = failedHistory.data.find((item) => item.revisionId === secondDraft.data.currentDraftRevisionId);
      expect(failed).toMatchObject({ indexingStatus: "failed", indexingAttempt: 1 });
      expect((await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "alpha", strategy: "lexical", topK: 10 }) }) as
        { data: { revisionId: string }[] }).data.map((item) => item.revisionId)).toContain(firstDraft.data.currentDraftRevisionId);
      expect((await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "beta", strategy: "lexical", topK: 10 }) }) as
        { data: { revisionId: string }[] }).data).toEqual([]);
      const retried = await check("retryPublicationIndexing", 200, { ...maya, ...ctx, documentId: firstDraft.data.id,
        publicationId: failed!.id, body: "{}" }) as { data: { indexingStatus: string; indexingAttempt: number } };
      expect(retried.data).toMatchObject({ indexingStatus: "indexed", indexingAttempt: 2 });
      expect((await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "beta", strategy: "lexical", topK: 10 }) }) as
        { data: { revisionId: string }[] }).data.map((item) => item.revisionId)).toContain(secondDraft.data.currentDraftRevisionId);
      expect((await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "alpha", strategy: "lexical", topK: 10 }) }) as
        { data: { revisionId: string }[] }).data).toEqual([]);
    });

    it("isolates evaluations to the current principal and reports deterministic metrics", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email, password: demoPassword })
      }));
      const maya = await login("maya@example.test");
      const sam = await login("sam@example.test");
      const ctx = { id: "workspace-checkout" };
      const doc = await check("createDocument", 201, { ...maya, ...ctx, body: JSON.stringify({
        collectionId: "collection-checkout", title: "Evaluation target", slug: "evaluation-target", description: "",
        tags: [], markdown: "# Evaluation target\n\nCheckout retries emit duplicate events.", changeSummary: "Created"
      }) }) as { data: { id: string; currentDraftRevisionId: string } };
      const review = await check("submitPublicationReview", 201, { ...maya, ...ctx, documentId: doc.data.id,
        body: JSON.stringify({ expectedRevisionId: doc.data.currentDraftRevisionId }) }) as { data: { id: string } };
      await check("approvePublicationReview", 200, { ...maya, ...ctx, reviewId: review.data.id,
        body: JSON.stringify({ expectedVersion: 1 }) });
      await check("publishReview", 200, { ...maya, ...ctx, reviewId: review.data.id,
        body: JSON.stringify({ expectedVersion: 2 }) });
      const label = { documentId: doc.data.id, chunkId: null, relevance: 3 };
      const datasetInput = { name: "Retrieval quality", description: "Synthetic relevance labels", cases: [
        { query: "duplicate events", principalId: "user-maya", relevanceLabels: [label],
          expectedCitationRevisionIds: [doc.data.currentDraftRevisionId], expectedEvidenceAvailability: "available" },
        { query: "no-such-term", principalId: "user-maya", relevanceLabels: [label],
          expectedCitationRevisionIds: [], expectedEvidenceAvailability: "available" },
        { query: "duplicate events", principalId: "user-maya", relevanceLabels: [],
          expectedCitationRevisionIds: [], expectedEvidenceAvailability: "unavailable" }
      ] };
      await check("createEvaluationDataset", 403, { ...sam, ...ctx, body: JSON.stringify(datasetInput) });
      await check("listEvaluationDatasets", 403, { ...sam, ...ctx });
      await check("listEvaluationRuns", 403, { ...sam, ...ctx });
      await check("createEvaluationDataset", 400, { ...maya, ...ctx, body: JSON.stringify({
        ...datasetInput, cases: [{ ...datasetInput.cases[0], principalId: "user-olivia" }]
      }) });
      const dataset = await check("createEvaluationDataset", 201, { ...maya, ...ctx,
        body: JSON.stringify(datasetInput) }) as { data: { id: string; version: number; cases: { id: string; query: string }[] } };
      await check("listEvaluationDatasetVersions", 403, { ...sam, ...ctx, datasetId: dataset.data.id });
      const updatedDataset = await check("updateEvaluationDataset", 200, { ...maya, ...ctx, datasetId: dataset.data.id,
        body: JSON.stringify({ ...datasetInput, description: "Version two", expectedVersion: 1,
          cases: [{ ...datasetInput.cases[0]!, query: "duplicate events retry" }, ...datasetInput.cases.slice(1)] })
      }) as { data: { id: string; version: number; description: string; cases: { id: string; query: string }[] } };
      expect(updatedDataset.data).toMatchObject({ id: dataset.data.id, version: 2, description: "Version two" });
      expect(updatedDataset.data.cases[0]?.id).not.toBe(dataset.data.cases[0]?.id);
      await check("updateEvaluationDataset", 409, { ...maya, ...ctx, datasetId: dataset.data.id,
        body: JSON.stringify({ ...datasetInput, expectedVersion: 1 }) });
      const versions = await check("listEvaluationDatasetVersions", 200, { ...maya, ...ctx, datasetId: dataset.data.id }) as
        { data: { version: number; description: string; cases: { id: string; query: string }[] }[] };
      expect(versions.data.map((item) => item.version)).toEqual([1, 2]);
      expect(versions.data[0]).toMatchObject({ version: 1, description: "Synthetic relevance labels" });
      expect(versions.data[0]?.cases[0]).toMatchObject({ id: dataset.data.cases[0]?.id, query: "duplicate events" });
      expect(versions.data[1]?.cases[0]).toMatchObject({ id: updatedDataset.data.cases[0]?.id, query: "duplicate events retry" });
      await check("createEvaluationDataset", 409, { ...maya, ...ctx, body: JSON.stringify(datasetInput) });
      await check("runEvaluation", 404, { ...maya, ...ctx,
        body: JSON.stringify({ datasetId: "missing-dataset", datasetVersion: 1, strategy: "lexical", topK: 10 }) });
      const run = await check("runEvaluation", 201, { ...maya, ...ctx, body: JSON.stringify({
        datasetId: dataset.data.id, datasetVersion: 1, strategy: "lexical", topK: 10
      }) }) as { data: unknown };
      expect(run.data).toMatchObject({
        status: "completed", datasetId: dataset.data.id, datasetVersion: 1,
        results: [
          { metrics: { precisionAtK: 0.1, recallAtK: 1, hitRateAtK: 1, reciprocalRank: 1, ndcgAtK: 1 }, failureCategory: null },
          { metrics: { precisionAtK: 0, recallAtK: 0, hitRateAtK: 0, reciprocalRank: 0, ndcgAtK: 0 },
            failureCategory: "missing-evidence" },
          { metrics: { precisionAtK: null, recallAtK: null, hitRateAtK: null, reciprocalRank: null, ndcgAtK: null },
            failureCategory: "unexpected-evidence" }
        ],
        aggregateMetrics: { precisionAtK: 0.05, recallAtK: 0.5, hitRateAtK: 0.5, reciprocalRank: 0.5, ndcgAtK: 0.5 }
      });
      expect((await check("listEvaluationDatasets", 200, { ...maya, ...ctx }) as { data: { id: string }[] }).data
        .map((item) => item.id)).toContain(dataset.data.id);
      await check("runEvaluation", 201, { ...maya, ...ctx, body: JSON.stringify({
        datasetId: dataset.data.id, datasetVersion: 2, strategy: "lexical", topK: 10
      }) });
      await check("runEvaluation", 201, { ...maya, ...ctx, body: JSON.stringify({
        datasetId: dataset.data.id, datasetVersion: 2, strategy: "vector", topK: 10
      }) });
      await check("runEvaluation", 201, { ...maya, ...ctx, body: JSON.stringify({
        datasetId: dataset.data.id, datasetVersion: 2, strategy: "hybrid", topK: 10
      }) });
      await check("runEvaluation", 404, { ...maya, ...ctx, body: JSON.stringify({
        datasetId: dataset.data.id, datasetVersion: 3, strategy: "lexical", topK: 10
      }) });
      expect((await check("listEvaluationDatasets", 200, { ...maya, ...ctx }) as
        { data: { id: string; version: number; description: string }[] }).data.find((item) => item.id === dataset.data.id))
        .toMatchObject({ version: 2, description: "Version two" });
      const history = (await check("listEvaluationRuns", 200, { ...maya, ...ctx }) as {
        data: { datasetVersion: number; retrievalConfiguration: { strategy: string } }[]
      }).data;
      expect(history).toHaveLength(4);
      expect(history.map((item) => `${item.datasetVersion}:${item.retrievalConfiguration.strategy}`)).toEqual([
        "1:lexical", "2:lexical", "2:vector", "2:hybrid"
      ]);
      const audit = await check("listAuditEvents", 200, { ...maya, query: `?workspaceId=${ctx.id}&limit=100` }) as
        { data: { items: { action: string; actorId: string | null }[] } };
      expect(audit.data.items.map((item) => item.action)).toEqual(expect.arrayContaining([
        "evaluation:dataset:create", "evaluation:dataset:update", "evaluation:run"
      ]));
      expect(audit.data.items.some((item) => item.action === "permission:deny" && item.actorId === "user-olivia")).toBe(false);
    });

    it("fences publication approvals against policy, membership and grant expiry races", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email, password: demoPassword })
      }));
      const maya = await login("maya@example.test");
      const sam = await login("sam@example.test");
      const ctx = { id: "workspace-checkout" };

      const document = await check("createDocument", 201, { ...maya, ...ctx, body: JSON.stringify({
        collectionId: "collection-checkout", title: "Race document", slug: "race-document",
        description: "", tags: [], markdown: "# Race", changeSummary: "Created"
      }) }) as { data: { id: string; currentDraftRevisionId: string } };
      const review = await check("submitPublicationReview", 201, { ...maya, ...ctx,
        documentId: document.data.id,
        body: JSON.stringify({ expectedRevisionId: document.data.currentDraftRevisionId })
      }) as { data: { id: string } };
      const target = { ...ctx, reviewId: review.data.id };

      await check("approvePublicationReview", 200, { ...maya, ...target,
        body: JSON.stringify({ expectedVersion: 1 }) });
      await check("updateWorkspacePublicationPolicy", 200, { ...maya, ...ctx, body: JSON.stringify({
        policy: "require-independent-reviewer", expectedPolicy: "allow-owner-self-approval"
      }) });
      const invalidated = await check("listPublicationReviews", 200, { ...maya, ...ctx }) as
        { data: { id: string; status: string; version: number; approvals: { invalidatedAt: string | null }[] }[] };
      expect(invalidated.data).toContainEqual(expect.objectContaining({
        id: review.data.id, status: "awaiting-review",
        approvals: [expect.objectContaining({ invalidatedAt: expect.any(String) })]
      }));
      await check("publishReview", 409, { ...maya, ...target,
        body: JSON.stringify({ expectedVersion: 3 }) });

      await check("updateWorkspacePublicationPolicy", 200, { ...maya, ...ctx, body: JSON.stringify({
        policy: "allow-owner-self-approval", expectedPolicy: "require-independent-reviewer"
      }) });
      await check("publishReview", 409, { ...maya, ...target,
        body: JSON.stringify({ expectedVersion: 3 }) });

      const expiringGrant = await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-document", resourceId: document.data.id,
        subjectType: "user", subjectId: "user-sam", actions: ["knowledge:publish"],
        effect: "allow", expiresAt: "2026-11-25T19:54:02.589Z"
      }) }) as { data: { id: string } };
      await check("approvePublicationReview", 200, { ...sam, ...target,
        body: JSON.stringify({ expectedVersion: 3 }) });
      timestamp = "2026-11-25T19:54:02.589Z";
      await check("publishReview", 409, { ...maya, ...target,
        body: JSON.stringify({ expectedVersion: 4 }) });
      const expiredApproval = await check("listPublicationReviews", 200, { ...maya, ...ctx }) as
        { data: { id: string; version: number; status: string; approvals: { invalidatedAt: string | null }[] }[] };
      expect(expiredApproval.data).toContainEqual(expect.objectContaining({
        id: review.data.id, version: 5, status: "awaiting-review",
        approvals: expect.arrayContaining([expect.objectContaining({ invalidatedAt: expect.any(String) })])
      }));
      await check("deleteResourceGrant", 204, { ...maya, ...ctx, grantId: expiringGrant.data.id });
      timestamp = "2026-11-25T19:53:57.589Z";

      const membershipGrant = await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-document", resourceId: document.data.id,
        subjectType: "user", subjectId: "user-sam", actions: ["knowledge:publish"],
        effect: "allow", expiresAt: null
      }) }) as { data: { id: string } };
      const membershipDocument = await check("createDocument", 201, { ...maya, ...ctx, body: JSON.stringify({
        collectionId: "collection-checkout", title: "Membership race", slug: "membership-race",
        description: "", tags: [], markdown: "# Membership", changeSummary: "Created"
      }) }) as { data: { id: string; currentDraftRevisionId: string } };
      const membershipReview = await check("submitPublicationReview", 201, { ...maya, ...ctx,
        documentId: membershipDocument.data.id,
        body: JSON.stringify({ expectedRevisionId: membershipDocument.data.currentDraftRevisionId })
      }) as { data: { id: string } };
      const membershipTarget = { ...ctx, reviewId: membershipReview.data.id };
      await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-document", resourceId: membershipDocument.data.id,
        subjectType: "user", subjectId: "user-sam", actions: ["knowledge:publish"],
        effect: "allow", expiresAt: null
      }) });
      await check("approvePublicationReview", 200, { ...sam, ...membershipTarget,
        body: JSON.stringify({ expectedVersion: 1 }) });
      const members = await check("listMembers", 200, { ...maya, ...ctx }) as
        { data: { membership: { id: string; userId: string } }[] };
      const samMembership = members.data.find((member) => member.membership.userId === "user-sam");
      expect(samMembership).toBeDefined();
      await check("removeMember", 204, { ...maya, ...ctx, memberId: samMembership!.membership.id });
      await check("publishReview", 409, { ...maya, ...target,
        body: JSON.stringify({ expectedVersion: 4 }) });
      await check("publishReview", 409, { ...maya, ...membershipTarget,
        body: JSON.stringify({ expectedVersion: 2 }) });
      const membershipQueue = await check("listPublicationReviews", 200, { ...maya, ...ctx }) as
        { data: { id: string; version: number; status: string; approvals: { invalidatedAt: string | null }[] }[] };
      expect(membershipQueue.data).toContainEqual(expect.objectContaining({
        id: membershipReview.data.id, version: 3, status: "awaiting-review",
        approvals: expect.arrayContaining([expect.objectContaining({ invalidatedAt: expect.any(String) })])
      }));
      await check("approvePublicationReview", 200, { ...maya, ...membershipTarget,
        body: JSON.stringify({ expectedVersion: 3 }) });
      await check("publishReview", 200, { ...maya, ...membershipTarget,
        body: JSON.stringify({ expectedVersion: 4 }) });
      await check("deleteResourceGrant", 204, { ...maya, ...ctx, grantId: membershipGrant.data.id });
    });

    it("configures publication policies without coupling them to connector mode", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email, password: demoPassword })
      }));
      const admin = await login("olivia@example.test");
      const maya = await login("maya@example.test");
      const sam = await login("sam@example.test");
      const ctx = { id: "workspace-checkout" };
      expect(await check("getWorkspace", 200, { ...maya, ...ctx })).toMatchObject({
        data: { publicationPolicy: "allow-owner-self-approval" }
      });
      expect(await check("getWorkspace", 200, { ...maya, id: "workspace-engineering" })).toMatchObject({
        data: { publicationPolicy: "require-independent-reviewer" }
      });
      const update = { policy: "require-independent-reviewer", expectedPolicy: "allow-owner-self-approval" };
      await check("getOrganisationPublicationPolicy", 403, maya);
      await check("updateOrganisationPublicationPolicy", 403, { ...maya, body: JSON.stringify({
        requireIndependentReview: true, expectedRequireIndependentReview: false
      }) });
      await check("updateWorkspacePublicationPolicy", 403, { ...sam, ...ctx, body: JSON.stringify(update) });
      await check("updateWorkspacePublicationPolicy", 403, { ...admin, ...ctx, body: JSON.stringify(update) });
      expect(await check("updateWorkspacePublicationPolicy", 200, { ...maya, ...ctx, body: JSON.stringify(update) }))
        .toMatchObject({ data: { configured: update.policy, effective: update.policy } });
      await check("updateWorkspacePublicationPolicy", 409, { ...maya, ...ctx, body: JSON.stringify(update) });
      await check("updateWorkspacePublicationPolicy", 200, { ...maya, ...ctx, body: JSON.stringify({
        policy: "allow-owner-self-approval", expectedPolicy: "require-independent-reviewer"
      }) });
      await check("updateOrganisationPublicationPolicy", 200, { ...admin, body: JSON.stringify({
        requireIndependentReview: true, expectedRequireIndependentReview: false
      }) });
      await check("updateOrganisationPublicationPolicy", 409, { ...admin, body: JSON.stringify({
        requireIndependentReview: true, expectedRequireIndependentReview: false
      }) });
      const workspaces = await check("listWorkspaces", 200, maya) as {
        data: { id: string; publicationPolicy: string; access: { effectivePublicationPolicy: string } }[]
      };
      expect(workspaces.data.find((item) => item.id === ctx.id)).toMatchObject({
        publicationPolicy: "allow-owner-self-approval", access: { effectivePublicationPolicy: "require-independent-reviewer" }
      });
      const events = await check("listAuditEvents", 200, { ...admin, query: `?workspaceId=${ctx.id}` }) as {
        data: { items: { action: string }[] }
      };
      expect(events.data.items.map((event) => event.action)).toContain("workspace:publication-policy:update");
      await check("updateOrganisationPublicationPolicy", 200, { ...admin, body: JSON.stringify({
        requireIndependentReview: false, expectedRequireIndependentReview: true
      }) });
    });

    it("enforces connector access modes through the shared contract", async () => {
      const olivia = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "olivia@example.test", password: demoPassword })
      }));
      const created = await check("createWorkspace", 201, { ...olivia, body: JSON.stringify({
        name: "Mode test", description: "", type: "knowledge"
      }) }) as { data: { id: string; connectorAccessMode: string; publicationPolicy: string } };
      expect(created.data.connectorAccessMode).toBe("managed");
      expect(created.data.publicationPolicy).toBe("require-independent-reviewer");
      const ctx = { ...olivia, id: created.data.id };
      const connector = { provider: "github", name: "Local", configuration: { accountLabel: "" } };
      await check("createConnector", 409, { ...ctx, body: JSON.stringify(connector) });
      await check("updateWorkspace", 200, { ...ctx, body: JSON.stringify({
        name: "Mode test", description: "", connectorAccessMode: "independent"
      }) });
      await check("createConnector", 201, { ...ctx, body: JSON.stringify(connector) });
      await check("updateWorkspace", 409, { ...ctx, body: JSON.stringify({
        name: "Mode test", description: "", connectorAccessMode: "managed"
      }) });
      expect(await check("getWorkspace", 200, ctx)).toMatchObject({
        data: { connectorAccessMode: "independent", publicationPolicy: "require-independent-reviewer" }
      });
      const agent = await check("createWorkspace", 201, { ...olivia, body: JSON.stringify({
        name: "Independent agent", description: "", type: "agent", connectorAccessMode: "independent"
      }) });
      expect(agent).toMatchObject({ data: { connectorAccessMode: "independent", type: "agent" } });
      const sam = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "sam@example.test", password: demoPassword })
      }));
      await check("updateWorkspace", 403, { ...sam, id: "workspace-checkout", body: JSON.stringify({
        name: "Checkout Knowledge", description: "", connectorAccessMode: "managed"
      }) });
    });

    it("authorizes, audits and revision-checks the Independent Jira Task opt-in in both transports", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email, password: demoPassword })
      }));
      const admin = await login("olivia@example.test"), member = await login("maya@example.test");
      const initial = await check("getOrganisationConnectorPolicy", 200, admin) as { data: { allowIndependentConnectors: boolean } };
      expect(initial.data).not.toHaveProperty("allowIndependentJiraTaskCreation");
      const body = { allowIndependentConnectors: initial.data.allowIndependentConnectors,
        expectedAllowIndependentConnectors: initial.data.allowIndependentConnectors, allowIndependentJiraTaskCreation: true };
      await check("updateOrganisationConnectorPolicy", 403, { ...member, body: JSON.stringify({ ...body, expectedRevision: 0 }) });
      await check("updateOrganisationConnectorPolicy", 409, { ...admin, body: JSON.stringify(body) });
      expect(await check("updateOrganisationConnectorPolicy", 200, { ...admin, body: JSON.stringify({ ...body, expectedRevision: 0 }) }))
        .toMatchObject({ data: { revision: 1, allowIndependentJiraTaskCreation: true } });
      await check("updateOrganisationConnectorPolicy", 409, { ...admin, body: JSON.stringify({ ...body, expectedRevision: 0 }) });
      expect(await check("updateOrganisationConnectorPolicy", 200, { ...admin, body: JSON.stringify({
        ...body, allowIndependentJiraTaskCreation: false, expectedRevision: 1
      }) })).toMatchObject({ data: { revision: 2, allowIndependentJiraTaskCreation: false } });
      const events = await check("listAuditEvents", 200, { ...admin, query: "?action=organisation%3Aconnector-policy%3Aupdate" });
      expect(events).toMatchObject({ data: { items: expect.arrayContaining([
        expect.objectContaining({ actorId: "user-olivia", metadata: expect.objectContaining({ allowIndependentJiraTaskCreation: true, connectorAccessRevision: 1 }) }),
        expect.objectContaining({ actorId: "user-olivia", metadata: expect.objectContaining({ allowIndependentJiraTaskCreation: false, connectorAccessRevision: 2 }) })
      ]) } });
    });

    it("enforces organisation connector policy for existing sources in both transports", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email, password: demoPassword })
      }));
      const admin = await login("olivia@example.test");
      const maya = await login("maya@example.test");
      const ctx = { ...maya, id: "workspace-checkout" };
      await check("getOrganisationConnectorPolicy", 403, maya);
      const connector = await check("createConnector", 201, { ...ctx, body: JSON.stringify({
        name: "Synthetic policy test", provider: "github", configuration: { accountLabel: "demo" }
      }) }) as { data: { id: string } };
      const source = await check("createSource", 201, { ...ctx, body: JSON.stringify({
        name: "Git", type: "git", connectorId: connector.data.id,
        configuration: { repository: "demo/repo", branch: "main", directory: "", filePaths: [], extensions: [] }
      }) }) as { data: { id: string } };
      const sourceCtx = { ...ctx, sourceId: source.data.id };
      const sync = await check("syncSource", 200, { ...sourceCtx, body: "{}" }) as { data: { job: { id: string } } };
      await check("runIngestionJob", 200, { ...ctx, jobId: sync.data.job.id, body: "{}" });
      const managed = await check("createWorkspace", 201, { ...admin, body: JSON.stringify({
        name: "Managed policy test", description: "", type: "knowledge"
      }) }) as { data: { id: string } };
      await check("updateOrganisationConnectorPolicy", 403, { ...maya, body: JSON.stringify({
        allowIndependentConnectors: false, expectedAllowIndependentConnectors: true
      }) });
      await check("updateOrganisationConnectorPolicy", 200, { ...admin, body: JSON.stringify({
        allowIndependentConnectors: false, expectedAllowIndependentConnectors: true
      }) });
      expect(await check("listConnectors", 200, ctx)).toMatchObject({ data: [{ id: connector.data.id, status: "policy-blocked" }] });
      expect(await check("listSources", 200, ctx)).toEqual({ data: [] });
      await check("getSource", 403, sourceCtx);
      await check("syncSource", 403, { ...sourceCtx, body: "{}" });
      await check("listSourceSnapshots", 403, sourceCtx);
      await check("testConnector", 403, { ...ctx, connectorId: connector.data.id, body: "{}" });
      await check("getIngestionOutput", 403, { ...ctx, jobId: sync.data.job.id });
      await check("createConnector", 403, { ...ctx, body: JSON.stringify({
        name: "Blocked", provider: "github", configuration: { accountLabel: "" }
      }) });
      await check("createWorkspace", 403, { ...admin, body: JSON.stringify({
        name: "Blocked", description: "", type: "agent", connectorAccessMode: "independent"
      }) });
      await check("updateWorkspace", 403, { ...admin, id: managed.data.id, body: JSON.stringify({
        name: "Managed policy test", description: "", connectorAccessMode: "independent"
      }) });
      await check("getQuickNote", 200, ctx);
      await check("updateOrganisationConnectorPolicy", 409, { ...admin, body: JSON.stringify({
        allowIndependentConnectors: true, expectedAllowIndependentConnectors: true
      }) });
      await check("updateOrganisationConnectorPolicy", 200, { ...admin, body: JSON.stringify({
        allowIndependentConnectors: true, expectedAllowIndependentConnectors: false
      }) });
      await check("getIngestionOutput", 200, { ...ctx, jobId: sync.data.job.id });
      await check("updateOrganisationConnectorPolicy", 200, { ...admin, body: JSON.stringify({
        allowIndependentConnectors: false, expectedAllowIndependentConnectors: true
      }) });
      const denial = await check("createResourceGrant", 201, { ...ctx, body: JSON.stringify({
        resourceType: "connector", resourceId: connector.data.id, subjectType: "user", subjectId: "user-maya",
        actions: ["connector:read"], effect: "deny", expiresAt: null
      }) }) as { data: { id: string } };
      await check("updateOrganisationConnectorPolicy", 200, { ...admin, body: JSON.stringify({
        allowIndependentConnectors: true, expectedAllowIndependentConnectors: false
      }) });
      await check("getIngestionOutput", 403, { ...ctx, jobId: sync.data.job.id });
      await check("deleteResourceGrant", 204, { ...ctx, grantId: denial.data.id });
      await check("getIngestionOutput", 200, { ...ctx, jobId: sync.data.job.id });
      await check("updateOrganisationConnectorPolicy", 200, { ...admin, body: JSON.stringify({
        allowIndependentConnectors: false, expectedAllowIndependentConnectors: true
      }) });
      await check("disableConnector", 200, { ...ctx, connectorId: connector.data.id, body: "{}" });
      await check("updateOrganisationConnectorPolicy", 200, { ...admin, body: JSON.stringify({
        allowIndependentConnectors: true, expectedAllowIndependentConnectors: false
      }) });
      await check("getIngestionOutput", 403, { ...ctx, jobId: sync.data.job.id });
    });

    it("manages simulated connectors and scoped source selections", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email, password: demoPassword })
      }));
      const maya = await login("maya@example.test");
      const jordan = await login("jordan@example.test");
      const ctx = { id: "workspace-checkout" };
      const connector = await check("createConnector", 201, { ...maya, ...ctx, body: JSON.stringify({
        provider: "confluence", name: "Synthetic Confluence", configuration: { accountLabel: "Demo" }
      }) }) as { data: { id: string; credentialReference?: string } };
      expect(connector.data.credentialReference).toBeUndefined();
      const connection = { ...ctx, connectorId: connector.data.id };
      await check("createConnector", 403, { ...jordan, ...ctx, body: JSON.stringify({
        provider: "jira", name: "Denied", configuration: { accountLabel: "" }
      }) });
      await check("createConnector", 400, { ...maya, ...ctx, body: JSON.stringify({
        provider: "jira", name: "No credentials", configuration: { accountLabel: "", token: "secret" }
      }) });
      await check("listConnectors", 200, { ...maya, ...ctx });
      await check("updateConnector", 200, { ...maya, ...connection, body: JSON.stringify({
        name: "Updated", configuration: { accountLabel: "Synthetic" }
      }) });
      expect(await check("testConnector", 200, { ...maya, ...connection, body: "{}" }))
        .toMatchObject({ data: { simulated: true, status: "succeeded" } });
      const external = { name: "Page source", type: "confluence", connectorId: connector.data.id,
        configuration: { pageUrl: "https://example.test/page", space: null, pageId: null, includeChildren: false } };
      const source = await check("createSource", 201, { ...maya, ...ctx, body: JSON.stringify(external) }) as { data: { id: string } };
      const sourceCtx = { ...ctx, sourceId: source.data.id };
      await check("getSource", 403, { ...jordan, ...sourceCtx });
      await delegateSource(maya, connector.data.id, external.configuration.pageUrl, "user-jordan");
      expect(await check("getSource", 200, { ...maya, ...sourceCtx })).toMatchObject({ data: { ...external, syncStatus: "not-synced" } });
      await check("getSource", 200, { ...jordan, ...sourceCtx });
      const connectorDeny = await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "connector", resourceId: connector.data.id, subjectType: "user", subjectId: "user-jordan",
        actions: ["connector:read"], effect: "deny", expiresAt: null
      }) }) as { data: { id: string } };
      expect((await check("listConnectors", 200, { ...jordan, ...ctx }) as { data: unknown[] }).data).toEqual([]);
      expect((await check("listSources", 200, { ...jordan, ...ctx }) as { data: unknown[] }).data).toEqual([]);
      await check("getSource", 403, { ...jordan, ...sourceCtx });
      expect(await check("evaluatePermission", 200, { ...maya, ...ctx, body: JSON.stringify({
        userId: "user-jordan", resourceType: "knowledge-source", resourceId: source.data.id, action: "knowledge:read"
      }) })).toMatchObject({ data: { allowed: false, reasonCode: "EXPLICIT_DENY" } });
      await check("deleteResourceGrant", 204, { ...maya, ...ctx, grantId: connectorDeny.data.id });
      await check("getSource", 200, { ...jordan, ...sourceCtx });
      await check("listSources", 200, { ...maya, ...ctx });
      await check("updateSource", 200, { ...maya, ...sourceCtx, body: JSON.stringify({ ...external, name: "Updated source" }) });
      await check("createSource", 400, { ...maya, ...ctx, body: JSON.stringify({
        ...external, configuration: { ...external.configuration, pageUrl: "https://name:secret@example.test/page" }
      }) });
      await check("createSource", 404, { ...maya, ...ctx, body: JSON.stringify({
        name: "Wrong provider", type: "jira", connectorId: connector.data.id,
        configuration: { project: "CHECKOUT", issue: null, jql: null, issueType: null }
      }) });
      await check("getSource", 404, { ...maya, ...sourceCtx, id: "workspace-engineering" });
      for (const [provider, selection] of [
        ["jira", { type: "jira", configuration: { project: "DEMO", issue: "DEMO-1", jql: null, issueType: null } }],
        ["github", { type: "git", configuration: { repository: "demo/repo", branch: "main", directory: "docs",
          filePaths: ["README.md"], extensions: [".md"] } }]
      ] as const) {
        const created = await check("createConnector", 201, { ...maya, ...ctx, body: JSON.stringify({
          provider, name: `${provider} fixture`, configuration: { accountLabel: "Demo" }
        }) }) as { data: { id: string } };
        expect(await check("createSource", 201, { ...maya, ...ctx, body: JSON.stringify({
          ...selection, name: `${provider} selection`, connectorId: created.data.id
        }) })).toMatchObject({ data: { ...selection, syncStatus: "not-synced" } });
      }
      for (const selection of [
        { type: "collection", configuration: { collectionId: "collection-checkout" } },
        { type: "quick-notes", configuration: { noteIds: ["note-checkout-retries"] } }
      ]) {
        expect(await check("createSource", 201, { ...maya, ...ctx, body: JSON.stringify({
          ...selection, name: `${selection.type} selection`, connectorId: null
        }) })).toMatchObject({ data: { ...selection, syncStatus: "not-synced" } });
      }
      await check("disableConnector", 200, { ...maya, ...connection, body: "{}" });
      expect(await check("testConnector", 200, { ...maya, ...connection, body: "{}" }))
        .toMatchObject({ data: { simulated: true, status: "unavailable" } });
      await check("createSource", 403, { ...maya, ...ctx, body: JSON.stringify(external) });
    });

    it("filters sources independently from connector and selected-resource access", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email, password: demoPassword })
      }));
      const maya = await login("maya@example.test");
      const jordan = await login("jordan@example.test");
      const ctx = { id: "workspace-checkout" };
      const source = await check("createSource", 201, { ...maya, ...ctx, body: JSON.stringify({
        type: "quick-notes", name: "Restricted selection", connectorId: null,
        configuration: { noteIds: ["note-checkout-retries"] }
      }) }) as { data: { id: string } };
      const sourceCtx = { ...ctx, sourceId: source.data.id };
      await check("getSource", 200, { ...jordan, ...sourceCtx });
      await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "quick-note", resourceId: "note-checkout-retries", subjectType: "user", subjectId: "user-jordan",
        actions: ["knowledge:read"], effect: "deny", expiresAt: null
      }) });
      await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-source", resourceId: source.data.id, subjectType: "user", subjectId: "user-jordan",
        actions: ["knowledge:read"], effect: "allow", expiresAt: null
      }) });
      const denials = async () => (await check("listAuditEvents", 200, { ...maya,
        query: "?workspaceId=workspace-checkout&action=permission%3Adeny" }) as { data: { items: unknown[] } }).data.items.length;
      const before = await denials();
      expect((await check("listSources", 200, { ...jordan, ...ctx }) as { data: unknown[] }).data).toEqual([]);
      await check("evaluatePermission", 404, { ...jordan, ...ctx, body: JSON.stringify({
        userId: "user-jordan", resourceType: "knowledge-source", resourceId: source.data.id, action: "knowledge:read"
      }) });
      const preview = await check("evaluatePermission", 200, { ...maya, ...ctx, body: JSON.stringify({
        userId: "user-jordan", resourceType: "knowledge-source", resourceId: source.data.id, action: "knowledge:read"
      }) }) as { data: { allowed: boolean } };
      expect(preview.data.allowed).toBe(false);
      expect(await denials()).toBe(before);
      await check("getSource", 403, { ...jordan, ...sourceCtx });
      expect(await denials()).toBe(before + 1);
      await check("createSource", 403, { ...jordan, ...ctx, body: JSON.stringify({
        type: "quick-notes", name: "Denied", connectorId: null, configuration: { noteIds: ["note-checkout-retries"] }
      }) });
    });

    it("previews and synchronizes immutable snapshots idempotently and reports connector failure", async () => {
      const maya = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "maya@example.test", password: demoPassword }) }));
      const ctx = { ...maya, id: "workspace-checkout" };
      const connector = await check("createConnector", 201, { ...ctx, body: JSON.stringify({
        provider: "confluence", name: "Synthetic", configuration: { accountLabel: "" }
      }) }) as { data: { id: string } };
      const input = { name: "Checkout page", type: "confluence", connectorId: connector.data.id,
        configuration: { pageUrl: "https://example.test/checkout", space: null, pageId: null, includeChildren: false } };
      expect(await check("previewSource", 200, { ...ctx, body: JSON.stringify(input) }))
        .toMatchObject({ data: { simulated: true, items: [{ content: expect.stringContaining("Checkout publishes") }] } });
      const source = await check("createSource", 201, { ...ctx, body: JSON.stringify(input) }) as { data: { id: string } };
      const sourceCtx = { ...ctx, sourceId: source.data.id };
      const first = await check("syncSource", 200, { ...sourceCtx, body: "{}" }) as {
        data: { outcome: string; snapshots: { id: string; content: string }[]; job: { status: string; snapshotIds: string[] } }
      };
      expect(first.data.outcome).toBe("created");
      expect(first.data.job).toMatchObject({ status: "queued", snapshotIds: [first.data.snapshots[0]?.id] });
      expect(await check("syncSource", 200, { ...sourceCtx, body: "{}" }))
        .toMatchObject({ data: { outcome: "unchanged", snapshots: [], job: null } });
      await check("updateSource", 200, { ...sourceCtx, body: JSON.stringify({
        ...input, configuration: { ...input.configuration, includeChildren: true }
      }) });
      expect(await check("syncSource", 200, { ...sourceCtx, body: "{}" })).toMatchObject({ data: { outcome: "created" } });
      const history = await check("listSourceSnapshots", 200, sourceCtx) as { data: { id: string; content: string }[] };
      expect(history.data).toHaveLength(2);
      expect(history.data[0]).toMatchObject(first.data.snapshots[0]!);
      await check("disableConnector", 200, { ...ctx, connectorId: connector.data.id, body: "{}" });
      expect(await check("syncSource", 200, { ...sourceCtx, body: "{}" })).toMatchObject({
        data: { outcome: "failed", source: { syncStatus: "failed" }, job: { status: "failed", error: { code: "CONNECTOR_UNAVAILABLE" } } }
      });
      expect((await check("listSourceSnapshots", 200, sourceCtx) as { data: unknown[] }).data).toHaveLength(2);
      const replacement = await check("createConnector", 201, { ...ctx, body: JSON.stringify({
        provider: "confluence", name: "Replacement", configuration: { accountLabel: "" }
      }) }) as { data: { id: string } };
      await check("updateSource", 200, { ...sourceCtx, body: JSON.stringify({ ...input, connectorId: replacement.data.id }) });
      expect(await check("syncSource", 200, { ...sourceCtx, body: "{}" }))
        .toMatchObject({ data: { outcome: "created", source: { syncStatus: "succeeded" } } });
      await check("resetDemo", 204, { principal: "owner", useCurrentControlPin: true });
      const newSession = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "maya@example.test", password: demoPassword }) }));
      await check("listSourceSnapshots", 404, { ...newSession, id: "workspace-checkout", sourceId: source.data.id });
    });

    it("runs, cancels and retries ingestion without publishing", async () => {
      const maya = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "maya@example.test", password: demoPassword }) }));
      const ctx = { ...maya, id: "workspace-checkout" };
      const source = await check("createSource", 201, { ...ctx, body: JSON.stringify({ name: "Notes", type: "quick-notes",
        connectorId: null, configuration: { noteIds: ["note-checkout-retries"] } }) }) as { data: { id: string } };
      const sync = await check("syncSource", 200, { ...ctx, sourceId: source.data.id, body: "{}" }) as {
        data: { job: { id: string; snapshotIds: string[] } }
      };
      const job = { ...ctx, jobId: sync.data.job.id };
      await check("getIngestionOutput", 404, job);
      expect(await check("cancelIngestionJob", 200, { ...job, body: "{}" })).toMatchObject({ data: { status: "cancelled" } });
      expect(await check("retryIngestionJob", 200, { ...job, body: "{}" })).toMatchObject({ data: { status: "queued", attempt: 2 } });
      expect(await check("runIngestionJob", 200, { ...job, body: "{}" })).toMatchObject({ data: { status: "completed", progress: 100 } });
      const output = await check("getIngestionOutput", 200, job) as { data: {
        sources: { snapshotId: string; content: string }[]; claims: { snapshotId: string; excerpt: string }[]
      } };
      expect(output.data.sources[0]?.snapshotId).toBe(sync.data.job.snapshotIds[0]);
      expect(output.data.claims.length).toBeGreaterThan(0);
      expect(output.data.sources[0]?.content).toContain(output.data.claims[0]?.excerpt);
      expect(output.data.claims[0]?.snapshotId).toBe(sync.data.job.snapshotIds[0]);
      await check("runIngestionJob", 409, { ...job, body: "{}" });
      await check("getIngestionJob", 404, { ...job, id: "workspace-engineering" });
      expect((await check("listIngestionJobs", 200, ctx) as { data: { id: string }[] }).data.map((item) => item.id)).toContain(job.jobId);
    });

    it("runs a resumable evidence-aware refinement and enforces source access", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, { body: JSON.stringify({ email, password: demoPassword }) }));
      const maya = await login("maya@example.test");
      const jordan = await login("jordan@example.test");
      const sam = await login("sam@example.test");
      const ctx = { id: "workspace-checkout" };
      const connector = await check("createConnector", 201, { ...maya, ...ctx, body: JSON.stringify({
        provider: "confluence", name: "Refinery source", configuration: { accountLabel: "" }
      }) }) as { data: { id: string } };
      const source = await check("createSource", 201, { ...maya, ...ctx, body: JSON.stringify({
        name: "Refinery source", type: "confluence", connectorId: connector.data.id,
        configuration: { pageUrl: "https://example.test/architecture", space: null, pageId: null, includeChildren: false }
      }) }) as { data: { id: string } };
      const sync = await check("syncSource", 200, { ...maya, ...ctx, sourceId: source.data.id, body: "{}" }) as { data: { job: { id: string } } };
      await check("runIngestionJob", 200, { ...maya, ...ctx, jobId: sync.data.job.id, body: "{}" });
      type Refinery = { session: { id: string; questions: { id: string; text: string }[]; status: string; unresolvedGapIds: string[] };
        version: number; claims: { id: string; evidenceIds: string[]; classification: string; verificationStatus: string }[];
        gapIds: string[]; questionEvidence: { target: string; targetId: string; evidenceId: string }[];
        assessments: { target: string; targetId: string; status: string; reviewedBy: string }[]; draftMarkdown: string | null };
      const created = (await check("createRefinementSession", 201, { ...maya, ...ctx, body: JSON.stringify({
        ingestionJobId: sync.data.job.id, title: "Architecture", objective: "architecture"
      }) }) as { data: Refinery }).data;
      const ref = { ...ctx, sessionId: created.session.id };
      expect(created.session.status).toBe("awaiting-answer");
      expect(created.claims[0]).toMatchObject({ classification: "source", verificationStatus: "unverified" });
      const body = JSON.stringify({ questionId: created.session.questions[0]!.id,
        text: "To decouple intake and allow independent scaling.", expectedVersion: created.version });
      const answered = (await check("answerRefinementQuestion", 200, { ...maya, ...ref, body }) as { data: Refinery }).data;
      expect(answered.session.questions.at(-1)?.text).toContain("downstream processing fails");
      expect(answered.claims.at(-1)).toMatchObject({ classification: "interview", verificationStatus: "unverified" });
      expect(answered.questionEvidence).toContainEqual({ target: "gap", targetId: answered.gapIds[0], evidenceId: answered.claims.at(-1)?.evidenceIds[0] });
      expect(answered.session.unresolvedGapIds).toContain(answered.gapIds[0]);
      await check("answerRefinementQuestion", 409, { ...maya, ...ref, body });
      expect((await check("getRefinementSession", 200, { ...maya, ...ref }) as { data: Refinery }).data).toEqual(answered);
      const draft = (await check("generateRefinementDraft", 200, { ...maya, ...ref,
        body: JSON.stringify({ expectedVersion: answered.version }) }) as { data: Refinery }).data;
      expect(draft.draftMarkdown).toContain("Evidence:");
      expect(draft.draftMarkdown).toContain("## Architecture and system behaviour");
      await check("generateRefinementDraft", 409, { ...maya, ...ref, body: JSON.stringify({ expectedVersion: draft.version }) });
      const laterAnswer = (await check("answerRefinementQuestion", 200, { ...maya, ...ref, body: JSON.stringify({
        questionId: answered.session.questions.at(-1)!.id, text: "The team reviews failed events.", expectedVersion: draft.version
      }) }) as { data: Refinery }).data;
      await check("reviewRefinementDraft", 409, { ...maya, ...ref, body: JSON.stringify({ expectedVersion: laterAnswer.version }) });
      const edited = (await check("editRefinementDraft", 200, { ...maya, ...ref,
        body: JSON.stringify({ expectedVersion: laterAnswer.version, markdown: "# Human edited draft" }) }) as { data: Refinery }).data;
      await check("generateRefinementDraft", 409, { ...maya, ...ref, body: JSON.stringify({ expectedVersion: edited.version }) });
      expect((await check("getRefinementSession", 200, { ...maya, ...ref }) as { data: Refinery }).data.draftMarkdown)
        .toBe("# Human edited draft");
      const reviewed = (await check("reviewRefinementDraft", 200, { ...maya, ...ref,
        body: JSON.stringify({ expectedVersion: edited.version }) }) as { data: Refinery }).data;
      expect(reviewed.session.status).toBe("in-review");
      const converted = await check("convertRefinementSession", 201, { ...maya, ...ref, body: JSON.stringify({
        collectionId: "collection-checkout", title: "Converted Architecture", slug: "converted-architecture",
        description: "", tags: [], changeSummary: "Converted from Refinery", expectedVersion: reviewed.version
      }) }) as { data: { id: string; refinerySource: { sourceId: string; sessionId: string } | null;
        currentDraftRevisionId: string } };
      expect(converted.data.refinerySource).toEqual({ sourceId: source.data.id, sessionId: created.session.id });
      const convertedDocument = { ...ctx, documentId: converted.data.id };
      await check("getDocument", 200, { ...maya, ...convertedDocument });
      const sourceDenial = await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-source", resourceId: source.data.id, subjectType: "user", subjectId: "user-sam",
        actions: ["knowledge:read"], effect: "deny", expiresAt: null
      }) }) as { data: { id: string } };
      await check("getDocument", 403, { ...sam, ...convertedDocument });
      await check("listDocuments", 200, { ...sam, ...ctx });
      await check("deleteResourceGrant", 204, { ...maya, ...ctx, grantId: sourceDenial.data.id });
      const convertedRevisions = await check("listDocumentRevisions", 200, { ...maya, ...convertedDocument }) as
        { data: { id: string; provenance: { type: string; referenceId: string }[] }[] };
      expect(convertedRevisions.data[0]?.id).toBe(converted.data.currentDraftRevisionId);
      expect(convertedRevisions.data[0]?.provenance.length).toBeGreaterThan(0);
      await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-document", resourceId: converted.data.id, subjectType: "user",
        subjectId: "user-sam", actions: ["knowledge:read", "knowledge:publish"], effect: "allow", expiresAt: null
      }) });
      const convertedSourceDeny = await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-source", resourceId: source.data.id, subjectType: "user",
        subjectId: "user-sam", actions: ["knowledge:read", "knowledge:publish"], effect: "deny", expiresAt: null
      }) }) as { data: { id: string } };
      await check("getDocument", 403, { ...sam, ...convertedDocument });
      await check("listDocuments", 200, { ...sam, ...ctx });
      await check("listDocumentPublications", 403, { ...sam, ...convertedDocument });
      expect((await check("searchKnowledge", 200, { ...sam, ...ctx,
        body: JSON.stringify({ query: "Human edited draft", strategy: "lexical", topK: 10 }) }) as
        { data: unknown[] }).data).toEqual([]);
      const convertedReview = await check("submitPublicationReview", 201, { ...maya, ...convertedDocument,
        body: JSON.stringify({ expectedRevisionId: converted.data.currentDraftRevisionId }) }) as
        { data: { id: string; version: number } };
      await check("approvePublicationReview", 403, { ...sam, ...ctx, reviewId: convertedReview.data.id,
        body: JSON.stringify({ expectedVersion: 1 }) });
      await check("approvePublicationReview", 200, { ...maya, ...ctx, reviewId: convertedReview.data.id,
        body: JSON.stringify({ expectedVersion: 1 }) });
      await check("publishReview", 200, { ...maya, ...ctx, reviewId: convertedReview.data.id,
        body: JSON.stringify({ expectedVersion: 2 }) });
      await check("listDocumentPublications", 403, { ...sam, ...convertedDocument });
      await delegateSource(maya, connector.data.id, "https://example.test/architecture", "user-sam");
      await check("deleteResourceGrant", 204, { ...maya, ...ctx, grantId: convertedSourceDeny.data.id });
      await check("getDocument", 200, { ...sam, ...convertedDocument });
      await check("listDocumentPublications", 200, { ...sam, ...convertedDocument });
      expect((await check("searchKnowledge", 200, { ...sam, ...ctx,
        body: JSON.stringify({ query: "Human edited", strategy: "lexical", topK: 10 }) }) as
        { data: { documentId: string }[] }).data.map((item) => item.documentId)).toContain(converted.data.id);
      await check("convertRefinementSession", 409, { ...maya, ...ref, body: JSON.stringify({
        collectionId: "collection-checkout", title: "Duplicate", slug: "duplicate",
        description: "", tags: [], changeSummary: "Duplicate", expectedVersion: edited.version
      }) });
      const runbook = (await check("createRefinementSession", 201, { ...maya, ...ctx, body: JSON.stringify({
        ingestionJobId: sync.data.job.id, title: "Operations", objective: "operational runbook"
      }) }) as { data: Refinery }).data;
      const claim = runbook.claims[0]!;
      const assessment = { target: "claim", targetId: claim.id, status: "verified", rationale: "Reviewed against source.",
        evidenceIds: claim.evidenceIds, expectedVersion: runbook.version };
      await check("assessRefinementEvidence", 403, { ...sam, ...ctx, sessionId: runbook.session.id, body: JSON.stringify(assessment) });
      await check("assessRefinementEvidence", 400, { ...maya, ...ctx, sessionId: runbook.session.id,
        body: JSON.stringify({ ...assessment, evidenceIds: [] }) });
      await check("assessRefinementEvidence", 400, { ...maya, ...ctx, sessionId: runbook.session.id,
        body: JSON.stringify({ ...assessment, evidenceIds: ["unknown-evidence"] }) });
      const denied = (await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-source", resourceId: source.data.id, subjectType: "user", subjectId: "user-maya",
        actions: ["knowledge:publish"], effect: "deny", expiresAt: null
      }) }) as { data: { id: string } }).data;
      await check("assessRefinementEvidence", 403, { ...maya, ...ctx, sessionId: runbook.session.id, body: JSON.stringify(assessment) });
      await check("deleteResourceGrant", 204, { ...maya, ...ctx, grantId: denied.id });
      const verified = (await check("assessRefinementEvidence", 200, { ...maya, ...ctx, sessionId: runbook.session.id,
        body: JSON.stringify(assessment) }) as { data: Refinery }).data;
      expect(verified.claims[0]?.verificationStatus).toBe("verified");
      expect(verified.assessments.at(-1)).toMatchObject({ target: "claim", targetId: claim.id, status: "verified", reviewedBy: "user-maya" });
      await check("assessRefinementEvidence", 409, { ...maya, ...ctx, sessionId: runbook.session.id, body: JSON.stringify(assessment) });
      const gapId = verified.gapIds[0]!;
      const resolved = (await check("assessRefinementEvidence", 200, { ...maya, ...ctx, sessionId: runbook.session.id,
        body: JSON.stringify({ target: "gap", targetId: gapId, status: "resolved", rationale: "Reviewed.",
          evidenceIds: claim.evidenceIds, expectedVersion: verified.version }) }) as { data: Refinery }).data;
      expect(resolved.session.unresolvedGapIds).not.toContain(gapId);
      const reopened = (await check("assessRefinementEvidence", 200, { ...maya, ...ctx, sessionId: runbook.session.id,
        body: JSON.stringify({ target: "gap", targetId: gapId, status: "open", rationale: "Needs further review.",
          evidenceIds: [], expectedVersion: resolved.version }) }) as { data: Refinery }).data;
      expect(reopened.session.unresolvedGapIds).toContain(gapId);
      const runbookDraft = (await check("generateRefinementDraft", 200, { ...maya, ...ctx, sessionId: runbook.session.id,
        body: JSON.stringify({ expectedVersion: reopened.version }) }) as { data: Refinery }).data;
      expect(runbookDraft.draftMarkdown).toContain("## Operational context and failure modes");
      expect(runbookDraft.draftMarkdown).toContain("(verified)");
      const disputed = (await check("assessRefinementEvidence", 200, { ...maya, ...ctx, sessionId: runbook.session.id,
        body: JSON.stringify({ ...assessment, status: "disputed", rationale: "Further review is needed.",
          expectedVersion: runbookDraft.version }) }) as { data: Refinery }).data;
      await check("reviewRefinementDraft", 409, { ...maya, ...ctx, sessionId: runbook.session.id,
        body: JSON.stringify({ expectedVersion: disputed.version }) });
      const cancelled = (await check("cancelRefinementSession", 200, { ...maya, ...ctx, sessionId: runbook.session.id,
        body: JSON.stringify({ expectedVersion: disputed.version }) }) as { data: Refinery }).data;
      expect(cancelled.session.status).toBe("cancelled");
      await check("editRefinementDraft", 409, { ...maya, ...ctx, sessionId: runbook.session.id,
        body: JSON.stringify({ expectedVersion: cancelled.version, markdown: "No" }) });
      await check("getRefinementSession", 404, { ...maya, ...ref, id: "workspace-engineering" });
      await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "connector", resourceId: connector.data.id, subjectType: "user", subjectId: "user-jordan",
        actions: ["connector:read"], effect: "deny", expiresAt: null
      }) });
      expect((await check("listRefinementSessions", 200, { ...jordan, ...ctx }) as { data: unknown[] }).data).toEqual([]);
      await check("getRefinementSession", 403, { ...jordan, ...ref });
      await check("getRefinementSession", 200, { ...maya, ...ref });
    });

    it("retains explicit contradiction review and supports reopening it", async () => {
      const maya = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "maya@example.test", password: demoPassword }) }));
      const ctx = { ...maya, id: "workspace-checkout" };
      const first = (await check("createQuickNote", 201, { ...ctx,
        body: JSON.stringify({ title: "First timeout", content: "Timeout is 10 seconds.", tags: [] }) }) as { data: { id: string } }).data;
      const second = (await check("createQuickNote", 201, { ...ctx,
        body: JSON.stringify({ title: "Second timeout", content: "Timeout is 30 seconds.", tags: [] }) }) as { data: { id: string } }).data;
      const source = (await check("createSource", 201, { ...ctx, body: JSON.stringify({
        name: "Conflicting timeouts", type: "quick-notes", connectorId: null, configuration: { noteIds: [first.id, second.id] }
      }) }) as { data: { id: string } }).data;
      const sync = (await check("syncSource", 200, { ...ctx, sourceId: source.id, body: "{}" }) as { data: { job: { id: string } } }).data;
      await check("runIngestionJob", 200, { ...ctx, jobId: sync.job.id, body: "{}" });
      type Ref = { version: number; session: { id: string; questions: { id: string }[] }; contradictionIds: string[];
        evidence: { id: string }[]; questionEvidence: { target: string; targetId: string; evidenceId: string }[];
        assessments: { status: string; rationale: string }[]; draftMarkdown: string | null };
      const created = (await check("createRefinementSession", 201, { ...ctx, body: JSON.stringify({
        ingestionJobId: sync.job.id, title: "Timeouts", objective: "architecture"
      }) }) as { data: Ref }).data;
      expect(created.contradictionIds).toHaveLength(1);
      const target = { ...ctx, sessionId: created.session.id };
      const answered = (await check("answerRefinementQuestion", 200, { ...target, body: JSON.stringify({
        questionId: created.session.questions[0]!.id, text: "The settings apply to different services.", expectedVersion: created.version
      }) }) as { data: Ref }).data;
      expect(answered.questionEvidence).toContainEqual({ target: "contradiction", targetId: created.contradictionIds[0],
        evidenceId: answered.evidence.at(-1)?.id });
      expect(answered.assessments).toEqual([]);
      const resolved = (await check("assessRefinementEvidence", 200, { ...target, body: JSON.stringify({
        target: "contradiction", targetId: created.contradictionIds[0], status: "resolved", rationale: "Reviewed both sources.",
        evidenceIds: answered.evidence.map((item) => item.id), expectedVersion: answered.version
      }) }) as { data: Ref }).data;
      const reopened = (await check("assessRefinementEvidence", 200, { ...target, body: JSON.stringify({
        target: "contradiction", targetId: created.contradictionIds[0], status: "open", rationale: "Review was premature.",
        evidenceIds: [], expectedVersion: resolved.version
      }) }) as { data: Ref }).data;
      expect(reopened.assessments.map((entry) => entry.status)).toEqual(["resolved", "open"]);
      const draft = (await check("generateRefinementDraft", 200, { ...target,
        body: JSON.stringify({ expectedVersion: reopened.version }) }) as { data: Ref }).data;
      expect(draft.draftMarkdown).toContain("Potential conflict");
    });

    it("shares only selected organisation resources with managed workspaces", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, { body: JSON.stringify({ email, password: demoPassword }) }));
      const admin = await login("olivia@example.test");
      const maya = await login("maya@example.test");
      const input = { provider: "github", name: "Shared Git", configuration: { accountLabel: "Synthetic" } };
      await check("createOrganisationConnector", 403, { ...maya, body: JSON.stringify(input) });
      const created = (await check("createOrganisationConnector", 201, { ...admin, body: JSON.stringify(input) }) as {
        data: { id: string; resources: { id: string; providerResourceId: string }[] }
      }).data;
      expect(created.resources).toHaveLength(2);
      expect((await check("listOrganisationConnectors", 200, admin) as { data: unknown[] }).data).toHaveLength(1);
      const context = { id: "workspace-engineering", connectorId: created.id };
      expect((await check("listConnectors", 200, { ...maya, ...context }) as { data: unknown[] }).data).toEqual([]);
      await check("saveOrganisationConnectorShare", 200, { ...admin, connectorId: created.id, body: JSON.stringify({
        workspaceId: context.id, resourceIds: [created.resources[0]!.id], status: "active", expectedRevision: null
      }) });
      const connectors = (await check("listConnectors", 200, { ...maya, ...context }) as {
        data: { resources: { id: string }[] }[]
      }).data;
      expect(connectors[0]?.resources.map((item) => item.id)).toEqual([created.resources[0]!.id]);
      await check("listConnectors", 403, { ...admin, ...context });
      await check("createSource", 404, { ...maya, ...context, body: JSON.stringify({
        name: "Forbidden", type: "git", connectorId: created.id,
        configuration: { repository: created.resources[1]!.providerResourceId, branch: "main", directory: "", filePaths: [], extensions: [] }
      }) });
      const source = (await check("createSource", 201, { ...maya, ...context, body: JSON.stringify({
        name: "Shared", type: "git", connectorId: created.id,
        configuration: { repository: created.resources[0]!.providerResourceId, branch: "main", directory: "", filePaths: [], extensions: [] }
      }) }) as { data: { id: string } }).data;
      await check("syncSource", 200, { ...maya, ...context, sourceId: source.id, body: "{}" });
      await check("saveOrganisationConnectorShare", 200, { ...admin, connectorId: created.id, body: JSON.stringify({
        workspaceId: context.id, resourceIds: [created.resources[0]!.id], status: "revoked", expectedRevision: 1
      }) });
      expect((await check("listSources", 200, { ...maya, ...context }) as { data: unknown[] }).data).toEqual([]);
      await check("getSource", 404, { ...maya, ...context, sourceId: source.id });
      await check("saveOrganisationConnectorShare", 409, { ...admin, connectorId: created.id, body: JSON.stringify({
        workspaceId: context.id, resourceIds: [created.resources[0]!.id], status: "active", expectedRevision: 1
      }) });
    });

    it("enforces managed Confluence page-tree scope through publication and connector revocation", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, { body: JSON.stringify({ email, password: demoPassword }) }));
      const admin = await login("olivia@example.test");
      const maya = await login("maya@example.test");
      const sam = await login("sam@example.test");
      const ctx = { id: "workspace-engineering" };
      const connector = (await check("createOrganisationConnector", 201, { ...admin, body: JSON.stringify({
        provider: "confluence", name: "Managed Confluence", configuration: { accountLabel: "Synthetic" }
      }) }) as { data: { id: string; resources: { id: string; providerResourceId: string; kind: string }[] } }).data;
      const page = connector.resources.find((resource) => resource.providerResourceId === "page-checkout-architecture");
      const pageTree = connector.resources.find((resource) => resource.providerResourceId === "tree:page-checkout-architecture");
      if (!page || !pageTree) throw new Error("Synthetic Confluence catalog is missing the checkout page or page tree");
      const share = async (resourceIds: string[], status: "active" | "revoked", expectedRevision: number | null) =>
        check("saveOrganisationConnectorShare", 200, { ...admin, connectorId: connector.id, body: JSON.stringify({
          workspaceId: ctx.id, resourceIds, status, expectedRevision
        }) });
      const pageSelection = { name: "Checkout page", type: "confluence", connectorId: connector.id,
        configuration: { pageUrl: null, space: null, pageId: page.providerResourceId, includeChildren: false } };
      const treeSelection = { ...pageSelection, name: "Checkout page tree",
        configuration: { ...pageSelection.configuration, includeChildren: true } };

      await share([page.id], "active", null);
      expect((await check("previewSource", 200, { ...maya, ...ctx, body: JSON.stringify(pageSelection) }) as
        { data: { items: { externalResourceId: string }[] } }).data.items.map((item) => item.externalResourceId))
        .toContain(page.providerResourceId);
      await check("previewSource", 404, { ...maya, ...ctx, body: JSON.stringify(treeSelection) });
      await share([page.id, pageTree.id], "active", 1);
      expect((await check("previewSource", 200, { ...maya, ...ctx, body: JSON.stringify(treeSelection) }) as
        { data: { items: { externalResourceId: string }[] } }).data.items.map((item) => item.externalResourceId))
        .toContain(pageTree.providerResourceId);

      const source = (await check("createSource", 201, { ...maya, ...ctx, body: JSON.stringify(treeSelection) }) as
        { data: { id: string } }).data;
      const sourceContext = { ...ctx, sourceId: source.id };
      const sync = (await check("syncSource", 200, { ...maya, ...sourceContext, body: "{}" }) as
        { data: { job: { id: string } } }).data;
      await check("runIngestionJob", 200, { ...maya, ...ctx, jobId: sync.job.id, body: "{}" });
      type Refinery = { session: { id: string; questions: { id: string }[] }; version: number };
      const refinement = (await check("createRefinementSession", 201, { ...maya, ...ctx, body: JSON.stringify({
        ingestionJobId: sync.job.id, title: "Checkout source notes", objective: "checkout architecture"
      }) }) as { data: Refinery }).data;
      const refinementContext = { ...ctx, sessionId: refinement.session.id };
      const answered = (await check("answerRefinementQuestion", 200, { ...maya, ...refinementContext, body: JSON.stringify({
        questionId: refinement.session.questions[0]!.id, text: "The team reviews failed checkout events.",
        expectedVersion: refinement.version
      }) }) as { data: Refinery }).data;
      const generated = (await check("generateRefinementDraft", 200, { ...maya, ...refinementContext, body: JSON.stringify({
        expectedVersion: answered.version
      }) }) as { data: Refinery }).data;
      const authoredDraft = "# Managed source-derived guidance\n\nThe managedpage sentinel describes checkout timeout recovery.";
      const edited = (await check("editRefinementDraft", 200, { ...maya, ...refinementContext, body: JSON.stringify({
        expectedVersion: generated.version, markdown: authoredDraft
      }) }) as { data: Refinery }).data;
      const reviewed = (await check("reviewRefinementDraft", 200, { ...maya, ...refinementContext, body: JSON.stringify({
        expectedVersion: edited.version
      }) }) as { data: Refinery }).data;
      const collection = (await check("createCollection", 201, { ...maya, ...ctx, body: JSON.stringify({
        name: "Managed connector evidence", description: "", tags: ["managed"]
      }) }) as { data: { id: string } }).data;
      const derived = (await check("convertRefinementSession", 201, { ...maya, ...refinementContext, body: JSON.stringify({
        collectionId: collection.id, title: "Managed checkout guidance", slug: "managed-checkout-guidance",
        description: "", tags: ["managed"], changeSummary: "Convert reviewed managed evidence", expectedVersion: reviewed.version
      }) }) as { data: { id: string; currentDraftRevisionId: string; refinerySource: { sourceId: string } | null } }).data;
      expect(derived.refinerySource).toMatchObject({ sourceId: source.id });

      const manual = (await check("createDocument", 201, { ...maya, ...ctx, body: JSON.stringify({
        collectionId: collection.id, title: "Manual dispatch guidance", slug: "manual-dispatch-guidance",
        description: "", tags: ["manual"], markdown: "# Manual guidance\n\nThe manualonly sentinel describes dispatch safeguards.",
        changeSummary: "Create independent manual guidance"
      }) }) as { data: { id: string; currentDraftRevisionId: string } }).data;
      await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-collection", resourceId: collection.id, subjectType: "user", subjectId: "user-sam",
        actions: ["knowledge:publish"], effect: "allow", expiresAt: null
      }) });
      const publishWithIndependentReview = async (documentId: string, revisionId: string, sourceId?: string) => {
        for (const resource of [
          { resourceType: "knowledge-document", resourceId: documentId },
          ...(sourceId ? [{ resourceType: "knowledge-source", resourceId: sourceId }] : [])
        ]) {
          await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
            ...resource, subjectType: "user", subjectId: "user-sam", actions: ["knowledge:publish"],
            effect: "allow", expiresAt: null
          }) });
        }
        const documentContext = { ...ctx, documentId };
        const review = (await check("submitPublicationReview", 201, { ...maya, ...documentContext,
          body: JSON.stringify({ expectedRevisionId: revisionId }) }) as { data: { id: string } }).data;
        await check("approvePublicationReview", 200, { ...sam, ...ctx, reviewId: review.id,
          body: JSON.stringify({ expectedVersion: 1 }) });
        await check("publishReview", 200, { ...maya, ...ctx, reviewId: review.id, body: JSON.stringify({ expectedVersion: 2 }) });
      };
      await publishWithIndependentReview(derived.id, derived.currentDraftRevisionId, source.id);
      await publishWithIndependentReview(manual.id, manual.currentDraftRevisionId);

      const derivedSearch = (await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "managedpage sentinel", strategy: "lexical", topK: 10 }) }) as
        { data: { documentId: string; revisionId: string; chunkId: string; citation: { documentId: string; chunkId: string } }[] }).data;
      const derivedResult = derivedSearch.find((result) => result.documentId === derived.id);
      if (!derivedResult) throw new Error("Published managed source-derived knowledge was not searchable");
      const manualSearch = (await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "manualonly sentinel", strategy: "lexical", topK: 10 }) }) as
        { data: { documentId: string; revisionId: string; chunkId: string; citation: { documentId: string; chunkId: string } }[] }).data;
      const manualResult = manualSearch.find((result) => result.documentId === manual.id);
      if (!manualResult) throw new Error("Published manually authored knowledge was not searchable");
      await check("getCitation", 200, { ...maya, ...ctx, documentId: derived.id, revisionId: derivedResult.revisionId,
        chunkId: derivedResult.chunkId });
      await check("getCitation", 200, { ...maya, ...ctx, documentId: manual.id, revisionId: manualResult.revisionId,
        chunkId: manualResult.chunkId });
      const dataset = (await check("createEvaluationDataset", 201, { ...maya, ...ctx, body: JSON.stringify({
        name: "Managed connector access", description: "Source-scoped synthetic evaluation", cases: [{
          query: "managedpage sentinel", principalId: "user-maya",
          relevanceLabels: [{ documentId: derived.id, chunkId: derivedResult.chunkId, relevance: 3 }],
          expectedCitationRevisionIds: [derivedResult.revisionId], expectedEvidenceAvailability: "available"
        }]
      }) }) as { data: { id: string } }).data;
      await check("runEvaluation", 201, { ...maya, ...ctx, body: JSON.stringify({
        datasetId: dataset.id, datasetVersion: 1, strategy: "lexical", topK: 10
      }) });

      await share([page.id, pageTree.id], "revoked", 2);
      expect((await check("listSources", 200, { ...maya, ...ctx }) as { data: unknown[] }).data).toEqual([]);
      expect((await check("listDocuments", 200, { ...maya, ...ctx }) as { data: { id: string }[] }).data.map((item) => item.id))
        .not.toContain(derived.id);
      await check("getDocument", 404, { ...maya, ...ctx, documentId: derived.id });
      await check("listDocumentRevisions", 404, { ...maya, ...ctx, documentId: derived.id });
      await check("listDocumentPublications", 404, { ...maya, ...ctx, documentId: derived.id });
      await check("getCitation", 404, { ...maya, ...ctx, documentId: derived.id, revisionId: derivedResult.revisionId,
        chunkId: derivedResult.chunkId });
      expect((await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "managedpage sentinel", strategy: "lexical", topK: 10 }) }) as
        { data: { documentId: string }[] }).data.map((item) => item.documentId)).not.toContain(derived.id);
      await check("getRefinementSession", 404, { ...maya, ...refinementContext });
      expect((await check("listEvaluationDatasets", 200, { ...maya, ...ctx }) as { data: { id: string }[] }).data)
        .not.toContainEqual(expect.objectContaining({ id: dataset.id }));
      expect((await check("listEvaluationRuns", 200, { ...maya, ...ctx }) as { data: unknown[] }).data).toEqual([]);
      await check("listEvaluationDatasetVersions", 404, { ...maya, ...ctx, datasetId: dataset.id });
      await check("runEvaluation", 404, { ...maya, ...ctx, body: JSON.stringify({
        datasetId: dataset.id, datasetVersion: 1, strategy: "lexical", topK: 10
      }) });

      await check("getDocument", 200, { ...maya, ...ctx, documentId: manual.id });
      await check("getCitation", 200, { ...maya, ...ctx, documentId: manual.id, revisionId: manualResult.revisionId,
        chunkId: manualResult.chunkId });
      expect((await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "manualonly sentinel", strategy: "lexical", topK: 10 }) }) as
        { data: { documentId: string }[] }).data.map((item) => item.documentId)).toContain(manual.id);
    });

    it("preserves historical citations and evaluation history across replacement publications", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, { body: JSON.stringify({ email, password: demoPassword }) }));
      const maya = await login("maya@example.test");
      const sam = await login("sam@example.test");
      const ctx = { id: "workspace-checkout" };
      const collection = (await check("createCollection", 201, { ...maya, ...ctx, body: JSON.stringify({
        name: "Continuity", description: "", tags: [], reviewIntervalDays: 1
      }) }) as { data: { id: string } }).data;
      const publish = async (documentId: string, revisionId: string) => {
        const review = (await check("submitPublicationReview", 201, { ...maya, ...ctx, documentId,
          body: JSON.stringify({ expectedRevisionId: revisionId }) }) as { data: { id: string } }).data;
        await check("approvePublicationReview", 200, { ...maya, ...ctx, reviewId: review.id, body: JSON.stringify({ expectedVersion: 1 }) });
        await check("publishReview", 200, { ...maya, ...ctx, reviewId: review.id, body: JSON.stringify({ expectedVersion: 2 }) });
      };
      const doc = (await check("createDocument", 201, { ...maya, ...ctx, body: JSON.stringify({
        collectionId: collection.id, title: "Continuity handbook", slug: "continuity-handbook", description: "",
        tags: [], markdown: "# Continuity\n\nThe continuity sentinel appears in revision one.", changeSummary: "Created"
      }) }) as { data: { id: string; currentDraftRevisionId: string } }).data;
      const revisionOne = doc.currentDraftRevisionId;
      await publish(doc.id, revisionOne);
      type Search = { data: { documentId: string; revisionId: string; chunkId: string }[];
        diagnostics: { authorizedDocumentCount: number; eligibleChunkCount: number; matchedChunkCount: number;
          returnedResultCount: number } };
      const searchOne = await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "continuity sentinel", strategy: "lexical", topK: 10 }) }) as Search;
      const firstResult = searchOne.data.find((result) => result.documentId === doc.id);
      if (!firstResult) throw new Error("Revision one was not searchable");
      expect(firstResult.revisionId).toBe(revisionOne);
      // Revision 1 citation before replacement.
      const citationOne = await check("getCitation", 200, { ...maya, ...ctx, documentId: doc.id,
        revisionId: revisionOne, chunkId: firstResult.chunkId }) as { data: { revisionId: string; excerpt: string } };
      expect(citationOne.data.revisionId).toBe(revisionOne);

      const dataset = (await check("createEvaluationDataset", 201, { ...maya, ...ctx, body: JSON.stringify({
        name: "Continuity relevance", description: "", cases: [{
          query: "continuity sentinel", principalId: "user-maya",
          relevanceLabels: [{ documentId: doc.id, chunkId: null, relevance: 3 }],
          expectedCitationRevisionIds: [revisionOne], expectedEvidenceAvailability: "available"
        }]
      }) }) as { data: { id: string } }).data;
      const firstRun = (await check("runEvaluation", 201, { ...maya, ...ctx, body: JSON.stringify({
        datasetId: dataset.id, datasetVersion: 1, strategy: "lexical", topK: 10
      }) }) as { data: { id: string } }).data;

      const saved = (await check("saveDocument", 200, { ...maya, ...ctx, documentId: doc.id, body: JSON.stringify({
        title: "Continuity handbook", slug: "continuity-handbook", description: "", tags: [],
        markdown: "# Continuity\n\nThe continuity sentinel appears in revision two.",
        changeSummary: "Replacement", expectedRevisionId: revisionOne
      }) }) as { data: { currentDraftRevisionId: string } }).data;
      const revisionTwo = saved.currentDraftRevisionId;
      await publish(doc.id, revisionTwo);
      const searchTwo = await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "continuity sentinel", strategy: "lexical", topK: 10 }) }) as Search;
      const documentResults = searchTwo.data.filter((result) => result.documentId === doc.id);
      // New searches retrieve only the active searchable revision.
      expect(documentResults.length).toBeGreaterThan(0);
      expect(documentResults.every((result) => result.revisionId === revisionTwo)).toBe(true);
      const secondResult = documentResults[0]!;
      // Revision 1 citation remains resolvable after revision 2 becomes searchable, without redirecting.
      const historicalCitation = await check("getCitation", 200, { ...maya, ...ctx, documentId: doc.id,
        revisionId: revisionOne, chunkId: firstResult.chunkId }) as { data: { revisionId: string; excerpt: string } };
      expect(historicalCitation.data.revisionId).toBe(revisionOne);
      expect(historicalCitation.data.excerpt).toContain("revision one");
      await check("getCitation", 200, { ...maya, ...ctx, documentId: doc.id,
        revisionId: revisionTwo, chunkId: secondResult.chunkId });
      // Mismatched historical pairs and unpublished drafts stay hidden.
      await check("getCitation", 404, { ...maya, ...ctx, documentId: doc.id,
        revisionId: revisionTwo, chunkId: firstResult.chunkId });
      const draft = (await check("saveDocument", 200, { ...maya, ...ctx, documentId: doc.id, body: JSON.stringify({
        title: "Continuity handbook", slug: "continuity-handbook", description: "", tags: [],
        markdown: "# Continuity\n\nAn unpublished draft.", changeSummary: "Draft", expectedRevisionId: revisionTwo
      }) }) as { data: { currentDraftRevisionId: string } }).data;
      await check("getCitation", 404, { ...maya, ...ctx, documentId: doc.id,
        revisionId: draft.currentDraftRevisionId, chunkId: firstResult.chunkId });

      // Historical evaluation references stay inspectable and runnable after the replacement.
      expect((await check("listEvaluationDatasets", 200, { ...maya, ...ctx }) as { data: { id: string }[] }).data)
        .toContainEqual(expect.objectContaining({ id: dataset.id }));
      expect((await check("listEvaluationDatasetVersions", 200, { ...maya, ...ctx, datasetId: dataset.id }) as
        { data: { version: number }[] }).data.map((version) => version.version)).toEqual([1]);
      expect((await check("listEvaluationRuns", 200, { ...maya, ...ctx }) as { data: { id: string }[] }).data)
        .toContainEqual(expect.objectContaining({ id: firstRun.id }));
      const replayRun = await check("runEvaluation", 201, { ...maya, ...ctx, body: JSON.stringify({
        datasetId: dataset.id, datasetVersion: 1, strategy: "lexical", topK: 10
      }) }) as { data: { results: { failureCategory: string | null }[] } };
      // Running against the current corpus is distinguished from inspecting history.
      expect(replayRun.data.results[0]?.failureCategory).toBe("unexpected-revision");

      // Source-aware freshness reflects the replacement publication and the new unpublished draft.
      const freshness = await check("getKnowledgeFreshness", 200, { ...maya, ...ctx }) as
        { data: { documentId: string; searchableRevisionId: string | null; publishedAt: string | null;
          indexingStatus: string | null; hasUnpublishedDraft: boolean; reviewIntervalDays: number | null;
          reviewDueAt: string | null; reviewOverdue: boolean }[] };
      expect(freshness.data.find((entry) => entry.documentId === doc.id)).toMatchObject({
        searchableRevisionId: revisionTwo, publishedAt: timestamp, indexingStatus: "indexed",
        hasUnpublishedDraft: true, reviewIntervalDays: 1, reviewOverdue: false
      });

      // Grant expiry must change results, counts and citations without an access revision change.
      await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-document", resourceId: doc.id, subjectType: "user", subjectId: "user-sam",
        actions: ["knowledge:read"], effect: "deny",
        expiresAt: new Date(Date.parse(timestamp) + 60 * 60 * 1000).toISOString()
      }) });
      const denied = await check("searchKnowledge", 200, { ...sam, ...ctx,
        body: JSON.stringify({ query: "continuity sentinel", strategy: "lexical", topK: 10 }) }) as Search;
      expect(denied.data).toEqual([]);
      expect(denied.diagnostics).toMatchObject({
        authorizedDocumentCount: 0, eligibleChunkCount: 0, matchedChunkCount: 0, returnedResultCount: 0
      });
      await check("getCitation", 404, { ...sam, ...ctx, documentId: doc.id,
        revisionId: revisionOne, chunkId: firstResult.chunkId });
      timestamp = new Date(Date.parse(timestamp) + 2 * 60 * 60 * 1000).toISOString();
      const restored = await check("searchKnowledge", 200, { ...sam, ...ctx,
        body: JSON.stringify({ query: "continuity sentinel", strategy: "lexical", topK: 10 }) }) as Search;
      expect(restored.data.length).toBeGreaterThan(0);
      expect(restored.data.every((result) => result.revisionId === revisionTwo)).toBe(true);
      expect(restored.diagnostics).toMatchObject({
        authorizedDocumentCount: 1, eligibleChunkCount: restored.data.length,
        matchedChunkCount: restored.data.length, returnedResultCount: restored.data.length
      });
      await check("getCitation", 200, { ...sam, ...ctx, documentId: doc.id,
        revisionId: revisionOne, chunkId: firstResult.chunkId });

      // Archived publications stop serving citations; other publications are unaffected.
      const second = (await check("createDocument", 201, { ...maya, ...ctx, body: JSON.stringify({
        collectionId: collection.id, title: "Archive target", slug: "archive-target", description: "",
        tags: [], markdown: "# Archive\n\nThe archivable sentinel appears once.", changeSummary: "Created"
      }) }) as { data: { id: string; currentDraftRevisionId: string } }).data;
      await publish(second.id, second.currentDraftRevisionId);
      const archivableSearch = await check("searchKnowledge", 200, { ...maya, ...ctx,
        body: JSON.stringify({ query: "archivable sentinel", strategy: "lexical", topK: 10 }) }) as Search;
      const archivableResult = archivableSearch.data.find((result) => result.documentId === second.id);
      if (!archivableResult) throw new Error("Archive target was not searchable");
      const publications = (await check("listDocumentPublications", 200, { ...maya, ...ctx, documentId: second.id }) as
        { data: { id: string; revisionId: string }[] }).data;
      const publicationId = publications.find((item) => item.revisionId === archivableResult.revisionId)?.id;
      if (!publicationId) throw new Error("Missing archive target publication");
      await check("archivePublication", 204, { ...maya, ...ctx, documentId: second.id, publicationId, body: "{}" });
      await check("getCitation", 404, { ...maya, ...ctx, documentId: second.id,
        revisionId: archivableResult.revisionId, chunkId: archivableResult.chunkId });
      await check("getCitation", 200, { ...maya, ...ctx, documentId: doc.id,
        revisionId: revisionOne, chunkId: firstResult.chunkId });

      // Citations never resolve across workspace boundaries.
      await check("getCitation", 404, { ...maya, id: "workspace-engineering", documentId: doc.id,
        revisionId: revisionTwo, chunkId: secondResult.chunkId });
    });

    it("invalidates approvals when the reviewer loses originating connector access", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, { body: JSON.stringify({ email, password: demoPassword }) }));
      const maya = await login("maya@example.test");
      const sam = await login("sam@example.test");
      const ctx = { id: "workspace-checkout" };
      const connector = (await check("createConnector", 201, { ...maya, ...ctx, body: JSON.stringify({
        provider: "confluence", name: "Origin connector", configuration: { accountLabel: "Synthetic" }
      }) }) as { data: { id: string } }).data;
      const source = (await check("createSource", 201, { ...maya, ...ctx, body: JSON.stringify({
        name: "Origin page", type: "confluence", connectorId: connector.id,
        configuration: { pageUrl: "https://example.test/origin", space: null, pageId: null, includeChildren: false }
      }) }) as { data: { id: string } }).data;
      const sync = (await check("syncSource", 200, { ...maya, ...ctx, sourceId: source.id, body: "{}" }) as
        { data: { job: { id: string } } }).data;
      await check("runIngestionJob", 200, { ...maya, ...ctx, jobId: sync.job.id, body: "{}" });
      type Refinery = { session: { id: string; questions: { id: string }[] }; version: number };
      const refinement = (await check("createRefinementSession", 201, { ...maya, ...ctx, body: JSON.stringify({
        ingestionJobId: sync.job.id, title: "Origin findings", objective: "origin guidance"
      }) }) as { data: Refinery }).data;
      const refinementContext = { ...ctx, sessionId: refinement.session.id };
      const answered = (await check("answerRefinementQuestion", 200, { ...maya, ...refinementContext, body: JSON.stringify({
        questionId: refinement.session.questions[0]!.id, text: "The origin page is reviewed quarterly.",
        expectedVersion: refinement.version
      }) }) as { data: Refinery }).data;
      const generated = (await check("generateRefinementDraft", 200, { ...maya, ...refinementContext, body: JSON.stringify({
        expectedVersion: answered.version
      }) }) as { data: Refinery }).data;
      const reviewed = (await check("reviewRefinementDraft", 200, { ...maya, ...refinementContext, body: JSON.stringify({
        expectedVersion: generated.version
      }) }) as { data: Refinery }).data;
      const collection = (await check("createCollection", 201, { ...maya, ...ctx, body: JSON.stringify({
        name: "Origin guidance", description: "", tags: []
      }) }) as { data: { id: string } }).data;
      const derived = (await check("convertRefinementSession", 201, { ...maya, ...refinementContext, body: JSON.stringify({
        collectionId: collection.id, title: "Origin derived guidance", slug: "origin-derived-guidance",
        description: "", tags: [], changeSummary: "Convert origin evidence", expectedVersion: reviewed.version
      }) }) as { data: { id: string; currentDraftRevisionId: string } }).data;
      for (const resource of [
        { resourceType: "knowledge-collection", resourceId: collection.id },
        { resourceType: "knowledge-document", resourceId: derived.id },
        { resourceType: "knowledge-source", resourceId: source.id }
      ]) {
        await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
          ...resource, subjectType: "user", subjectId: "user-sam", actions: ["knowledge:publish"],
          effect: "allow", expiresAt: null
        }) });
      }
      await delegateSource(maya, connector.id, "https://example.test/origin", "user-sam");
      const review = (await check("submitPublicationReview", 201, { ...maya, ...ctx, documentId: derived.id,
        body: JSON.stringify({ expectedRevisionId: derived.currentDraftRevisionId }) }) as { data: { id: string } }).data;
      await check("approvePublicationReview", 200, { ...sam, ...ctx, reviewId: review.id,
        body: JSON.stringify({ expectedVersion: 1 }) });
      // The reviewer loses access to the originating connector only; document permissions are untouched
      // and the publisher retains complete access.
      const deny = (await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "connector", resourceId: connector.id, subjectType: "user", subjectId: "user-sam",
        actions: ["connector:read"], effect: "deny", expiresAt: null
      }) }) as { data: { id: string } }).data;
      await check("getDocument", 200, { ...maya, ...ctx, documentId: derived.id });
      expect((await check("listDocuments", 200, { ...sam, ...ctx }) as { data: { id: string }[] }).data
        .map((item) => item.id)).not.toContain(derived.id);
      await check("publishReview", 409, { ...maya, ...ctx, reviewId: review.id, body: JSON.stringify({ expectedVersion: 2 }) });
      const reviews = (await check("listPublicationReviews", 200, { ...maya, ...ctx }) as
        { data: { id: string; status: string; version: number; approvals: { invalidatedAt: string | null }[] }[] }).data;
      const invalidated = reviews.find((item) => item.id === review.id);
      expect(invalidated).toMatchObject({ status: "awaiting-review", version: 3 });
      expect(invalidated?.approvals.map((approval) => approval.invalidatedAt !== null)).toEqual([true]);
      // Restoring the reviewer's originating access allows a fresh approval and publication.
      await check("deleteResourceGrant", 204, { ...maya, ...ctx, grantId: deny.id });
      await check("approvePublicationReview", 200, { ...sam, ...ctx, reviewId: review.id,
        body: JSON.stringify({ expectedVersion: 3 }) });
      await check("publishReview", 200, { ...maya, ...ctx, reviewId: review.id, body: JSON.stringify({ expectedVersion: 4 }) });
    });

    it("reports source-aware knowledge freshness deterministically", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, { body: JSON.stringify({ email, password: demoPassword }) }));
      let maya = await login("maya@example.test");
      const ctx = { id: "workspace-checkout" };
      const note = (await check("createQuickNote", 201, { ...maya, ...ctx, body: JSON.stringify({
        title: "Freshness origin", content: "The freshness sentinel is synchronised.", tags: []
      }) }) as { data: { id: string; version: number } }).data;
      const source = (await check("createSource", 201, { ...maya, ...ctx, body: JSON.stringify({
        name: "Freshness notes", type: "quick-notes", connectorId: null, configuration: { noteIds: [note.id] }
      }) }) as { data: { id: string } }).data;
      const sync = (await check("syncSource", 200, { ...maya, ...ctx, sourceId: source.id, body: "{}" }) as
        { data: { job: { id: string } } }).data;
      await check("runIngestionJob", 200, { ...maya, ...ctx, jobId: sync.job.id, body: "{}" });
      type Refinery = { session: { id: string; questions: { id: string }[] }; version: number };
      const refinement = (await check("createRefinementSession", 201, { ...maya, ...ctx, body: JSON.stringify({
        ingestionJobId: sync.job.id, title: "Freshness findings", objective: "freshness guidance"
      }) }) as { data: Refinery }).data;
      const refinementContext = { ...ctx, sessionId: refinement.session.id };
      const answered = (await check("answerRefinementQuestion", 200, { ...maya, ...refinementContext, body: JSON.stringify({
        questionId: refinement.session.questions[0]!.id, text: "The note is synchronised on demand.",
        expectedVersion: refinement.version
      }) }) as { data: Refinery }).data;
      const generated = (await check("generateRefinementDraft", 200, { ...maya, ...refinementContext, body: JSON.stringify({
        expectedVersion: answered.version
      }) }) as { data: Refinery }).data;
      const reviewed = (await check("reviewRefinementDraft", 200, { ...maya, ...refinementContext, body: JSON.stringify({
        expectedVersion: generated.version
      }) }) as { data: Refinery }).data;
      const collection = (await check("createCollection", 201, { ...maya, ...ctx, body: JSON.stringify({
        name: "Freshness guidance", description: "", tags: [], reviewIntervalDays: 1
      }) }) as { data: { id: string } }).data;
      const derived = (await check("convertRefinementSession", 201, { ...maya, ...refinementContext, body: JSON.stringify({
        collectionId: collection.id, title: "Freshness derived guidance", slug: "freshness-derived-guidance",
        description: "", tags: [], changeSummary: "Convert freshness evidence", expectedVersion: reviewed.version
      }) }) as { data: { id: string; currentDraftRevisionId: string } }).data;
      const review = (await check("submitPublicationReview", 201, { ...maya, ...ctx, documentId: derived.id,
        body: JSON.stringify({ expectedRevisionId: derived.currentDraftRevisionId }) }) as { data: { id: string } }).data;
      await check("approvePublicationReview", 200, { ...maya, ...ctx, reviewId: review.id, body: JSON.stringify({ expectedVersion: 1 }) });
      await check("publishReview", 200, { ...maya, ...ctx, reviewId: review.id, body: JSON.stringify({ expectedVersion: 2 }) });

      type FreshnessEntry = { documentId: string; publishedAt: string | null; indexingStatus: string | null;
        hasUnpublishedDraft: boolean; reviewIntervalDays: number | null; reviewDueAt: string | null;
        reviewOverdue: boolean; source: { sourceId: string; lastSuccessfulSyncAt: string | null;
          latestSnapshotId: string | null; publishedSnapshotIds: string[]; hasNewerSourceMaterial: boolean } | null };
      const firstOverview = (await check("getKnowledgeFreshness", 200, { ...maya, ...ctx }) as
        { data: FreshnessEntry[] }).data;
      const fresh = firstOverview.find((entry) => entry.documentId === derived.id);
      if (!fresh?.source) throw new Error("Derived document is missing source freshness");
      expect(fresh).toMatchObject({
        publishedAt: timestamp, indexingStatus: "indexed", hasUnpublishedDraft: false,
        reviewIntervalDays: 1, reviewOverdue: false
      });
      expect(fresh.reviewDueAt).toBe(new Date(Date.parse(timestamp) + 24 * 60 * 60 * 1000).toISOString());
      expect(fresh.source).toMatchObject({
        sourceId: source.id, lastSuccessfulSyncAt: timestamp, hasNewerSourceMaterial: false
      });
      expect(fresh.source.publishedSnapshotIds).toContain(fresh.source.latestSnapshotId);

      // A changed source snapshot is reported as newer source material, distinct from unpublished edits.
      await check("updateQuickNote", 200, { ...maya, ...ctx, noteId: note.id, body: JSON.stringify({
        title: "Freshness origin", content: "The freshness sentinel changed upstream.", tags: [],
        expectedVersion: note.version
      }) });
      const newerSync = (await check("syncSource", 200, { ...maya, ...ctx, sourceId: source.id, body: "{}" }) as
        { data: { job: { id: string } | null } }).data;
      if (!newerSync.job) throw new Error("Changed source material did not produce an ingestion job");
      const changedOverview = (await check("getKnowledgeFreshness", 200, { ...maya, ...ctx }) as
        { data: FreshnessEntry[] }).data;
      const changed = changedOverview.find((entry) => entry.documentId === derived.id);
      if (!changed?.source) throw new Error("Derived document lost source freshness");
      expect(changed.hasUnpublishedDraft).toBe(false);
      expect(changed.source.hasNewerSourceMaterial).toBe(true);
      expect(changed.source.publishedSnapshotIds).not.toContain(changed.source.latestSnapshotId);
      // An authorised member can start a new refinement session from the newer material.
      await check("runIngestionJob", 200, { ...maya, ...ctx, jobId: newerSync.job.id, body: "{}" });
      await check("createRefinementSession", 201, { ...maya, ...ctx, body: JSON.stringify({
        ingestionJobId: newerSync.job.id, title: "Refreshed findings", objective: "refresh guidance"
      }) });

      // The injected clock drives the configured review interval deterministically.
      timestamp = new Date(Date.parse(timestamp) + 2 * 24 * 60 * 60 * 1000).toISOString();
      maya = await login("maya@example.test");
      const overdueOverview = (await check("getKnowledgeFreshness", 200, { ...maya, ...ctx }) as
        { data: FreshnessEntry[] }).data;
      expect(overdueOverview.find((entry) => entry.documentId === derived.id)).toMatchObject({ reviewOverdue: true });
    });

    it("detects changed, added and removed source resources by stable identifier", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, { body: JSON.stringify({ email, password: demoPassword }) }));
      const maya = await login("maya@example.test");
      const ctx = { id: "workspace-checkout" };
      const material = (await check("createCollection", 201, { ...maya, ...ctx, body: JSON.stringify({
        name: "Source material", description: "", tags: []
      }) }) as { data: { id: string } }).data;
      const createMaterial = async (title: string, slug: string, markdown: string) =>
        (await check("createDocument", 201, { ...maya, ...ctx, body: JSON.stringify({
          collectionId: material.id, title, slug, description: "", tags: [], markdown, changeSummary: "Created"
        }) }) as { data: { id: string; currentDraftRevisionId: string } }).data;
      const alpha = await createMaterial("Alpha guidance", "alpha-guidance", "# Alpha\n\nThe alpha procedure is documented here.");
      const beta = await createMaterial("Beta guidance", "beta-guidance", "# Beta\n\nThe beta procedure is documented here.");
      const source = (await check("createSource", 201, { ...maya, ...ctx, body: JSON.stringify({
        name: "Material collection", type: "collection", connectorId: null, configuration: { collectionId: material.id }
      }) }) as { data: { id: string } }).data;
      const sync = (await check("syncSource", 200, { ...maya, ...ctx, sourceId: source.id, body: "{}" }) as
        { data: { job: { id: string } } }).data;
      await check("runIngestionJob", 200, { ...maya, ...ctx, jobId: sync.job.id, body: "{}" });
      type Refinery = { session: { id: string; questions: { id: string }[] }; version: number };
      const refinement = (await check("createRefinementSession", 201, { ...maya, ...ctx, body: JSON.stringify({
        ingestionJobId: sync.job.id, title: "Material findings", objective: "material guidance"
      }) }) as { data: Refinery }).data;
      const refinementContext = { ...ctx, sessionId: refinement.session.id };
      const answered = (await check("answerRefinementQuestion", 200, { ...maya, ...refinementContext, body: JSON.stringify({
        questionId: refinement.session.questions[0]!.id, text: "Both procedures are reviewed monthly.",
        expectedVersion: refinement.version
      }) }) as { data: Refinery }).data;
      const generated = (await check("generateRefinementDraft", 200, { ...maya, ...refinementContext, body: JSON.stringify({
        expectedVersion: answered.version
      }) }) as { data: Refinery }).data;
      const reviewed = (await check("reviewRefinementDraft", 200, { ...maya, ...refinementContext, body: JSON.stringify({
        expectedVersion: generated.version
      }) }) as { data: Refinery }).data;
      const target = (await check("createCollection", 201, { ...maya, ...ctx, body: JSON.stringify({
        name: "Material guidance", description: "", tags: []
      }) }) as { data: { id: string } }).data;
      const derived = (await check("convertRefinementSession", 201, { ...maya, ...refinementContext, body: JSON.stringify({
        collectionId: target.id, title: "Material derived guidance", slug: "material-derived-guidance",
        description: "", tags: [], changeSummary: "Convert material evidence", expectedVersion: reviewed.version
      }) }) as { data: { id: string; currentDraftRevisionId: string } }).data;
      const review = (await check("submitPublicationReview", 201, { ...maya, ...ctx, documentId: derived.id,
        body: JSON.stringify({ expectedRevisionId: derived.currentDraftRevisionId }) }) as { data: { id: string } }).data;
      await check("approvePublicationReview", 200, { ...maya, ...ctx, reviewId: review.id, body: JSON.stringify({ expectedVersion: 1 }) });
      await check("publishReview", 200, { ...maya, ...ctx, reviewId: review.id, body: JSON.stringify({ expectedVersion: 2 }) });

      type Entry = { documentId: string; source: { publishedSnapshotIds: string[]; changedResourceIds: string[];
        addedResourceIds: string[]; removedResourceIds: string[]; hasNewerSourceMaterial: boolean } | null };
      const initial = (await check("getKnowledgeFreshness", 200, { ...maya, ...ctx }) as { data: Entry[] }).data
        .find((entry) => entry.documentId === derived.id);
      if (!initial?.source) throw new Error("Derived document is missing source freshness");
      expect(initial.source.publishedSnapshotIds).toHaveLength(2);
      expect(initial.source).toMatchObject({
        changedResourceIds: [], addedResourceIds: [], removedResourceIds: [], hasNewerSourceMaterial: false
      });

      // Change alpha, add gamma and remove beta, then re-synchronise.
      await check("saveDocument", 200, { ...maya, ...ctx, documentId: alpha.id, body: JSON.stringify({
        title: "Alpha guidance", slug: "alpha-guidance", description: "", tags: [],
        markdown: "# Alpha\n\nThe alpha procedure changed upstream.", changeSummary: "Changed",
        expectedRevisionId: alpha.currentDraftRevisionId
      }) });
      const gamma = await createMaterial("Gamma guidance", "gamma-guidance", "# Gamma\n\nThe gamma procedure is new.");
      await check("archiveDocument", 200, { ...maya, ...ctx, documentId: beta.id, body: JSON.stringify({
        expectedRevisionId: beta.currentDraftRevisionId
      }) });
      await check("syncSource", 200, { ...maya, ...ctx, sourceId: source.id, body: "{}" });
      const updated = (await check("getKnowledgeFreshness", 200, { ...maya, ...ctx }) as { data: Entry[] }).data
        .find((entry) => entry.documentId === derived.id);
      if (!updated?.source) throw new Error("Derived document lost source freshness");
      expect(updated.source).toMatchObject({
        changedResourceIds: [alpha.id], addedResourceIds: [gamma.id], removedResourceIds: [beta.id],
        hasNewerSourceMaterial: true
      });
    });

    it("filters failed jobs by their original connector after the source changes", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, { body: JSON.stringify({ email, password: demoPassword }) }));
      const maya = await login("maya@example.test");
      const jordan = await login("jordan@example.test");
      const ctx = { id: "workspace-checkout" };
      const create = async () => (await check("createConnector", 201, { ...maya, ...ctx,
        body: JSON.stringify({ provider: "confluence", name: "Connector", configuration: { accountLabel: "" } })
      }) as { data: { id: string } }).data.id;
      const old = await create();
      const replacement = await create();
      const input = { name: "Source", type: "confluence", connectorId: old,
        configuration: { pageUrl: "https://example.test/old", space: null, pageId: null, includeChildren: false } };
      const source = await check("createSource", 201, { ...maya, ...ctx, body: JSON.stringify(input) }) as { data: { id: string } };
      await check("disableConnector", 200, { ...maya, ...ctx, connectorId: old, body: "{}" });
      const sync = await check("syncSource", 200, { ...maya, ...ctx, sourceId: source.data.id, body: "{}" }) as { data: { job: { id: string } } };
      await check("updateSource", 200, { ...maya, ...ctx, sourceId: source.data.id,
        body: JSON.stringify({ ...input, connectorId: replacement }) });
      await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "connector", resourceId: old, subjectType: "user", subjectId: "user-jordan",
        actions: ["connector:read"], effect: "deny", expiresAt: null
      }) });
      expect((await check("listIngestionJobs", 200, { ...jordan, ...ctx }) as { data: unknown[] }).data).toEqual([]);
      await check("getIngestionJob", 403, { ...jordan, ...ctx, jobId: sync.data.job.id });
      expect(await check("retryIngestionJob", 200, { ...maya, ...ctx, jobId: sync.data.job.id, body: "{}" }))
        .toMatchObject({ data: { status: "queued" } });
    });

    it("filters collection snapshots using current document and note permissions", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, { body: JSON.stringify({ email, password: demoPassword }) }));
      const maya = await login("maya@example.test");
      const jordan = await login("jordan@example.test");
      const ctx = { id: "workspace-checkout" };
      const input = { name: "Collection source", type: "collection", connectorId: null,
        configuration: { collectionId: "collection-checkout" } };
      const source = await check("createSource", 201, { ...maya, ...ctx, body: JSON.stringify(input) }) as { data: { id: string } };
      const sourceCtx = { ...ctx, sourceId: source.data.id };
      await check("syncSource", 200, { ...maya, ...sourceCtx, body: "{}" });
      expect((await check("listSourceSnapshots", 200, { ...jordan, ...sourceCtx }) as { data: unknown[] }).data).toHaveLength(1);
      await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-document", resourceId: "document-checkout-architecture", subjectType: "user", subjectId: "user-jordan",
        actions: ["knowledge:read"], effect: "deny", expiresAt: null
      }) });
      expect(await check("previewSource", 200, { ...jordan, ...ctx, body: JSON.stringify(input) }))
        .toMatchObject({ data: { items: [] } });
      expect((await check("listSourceSnapshots", 200, { ...jordan, ...sourceCtx }) as { data: unknown[] }).data).toEqual([]);
      expect((await check("listSourceSnapshots", 200, { ...maya, ...sourceCtx }) as { data: unknown[] }).data).toHaveLength(1);
      await check("syncSource", 403, { ...jordan, ...sourceCtx, body: "{}" });
      await check("listSourceSnapshots", 404, { ...maya, ...sourceCtx, id: "workspace-engineering" });
    });

    it("records partial synthetic imports and queues retained snapshots after recovery", async () => {
      const maya = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "maya@example.test", password: demoPassword }) }));
      const ctx = { ...maya, id: "workspace-checkout" };
      const connector = await check("createConnector", 201, { ...ctx, body: JSON.stringify({
        provider: "github", name: "Synthetic Git", configuration: { accountLabel: "" }
      }) }) as { data: { id: string } };
      const input = { name: "Git source", type: "git", connectorId: connector.data.id,
        configuration: { repository: "demo/checkout", branch: "main", directory: "", filePaths: ["README.md", "missing.md"], extensions: [".md"] } };
      expect(await check("previewSource", 200, { ...ctx, body: JSON.stringify(input) })).toMatchObject({
        data: { items: [{ title: "README.md" }], failures: ["Synthetic file unavailable: missing.md"] }
      });
      const source = await check("createSource", 201, { ...ctx, body: JSON.stringify(input) }) as { data: { id: string } };
      const sourceCtx = { ...ctx, sourceId: source.data.id };
      const partial = await check("syncSource", 200, { ...sourceCtx, body: "{}" }) as {
        data: { snapshots: { id: string }[]; outcome: string; job: { status: string; error: { code: string } } }
      };
      expect(partial.data).toMatchObject({ outcome: "partial", job: { status: "failed", error: { code: "PARTIAL_IMPORT" } } });
      expect(partial.data.snapshots).toHaveLength(1);
      expect(await check("syncSource", 200, { ...sourceCtx, body: "{}" })).toMatchObject({
        data: { outcome: "partial", snapshots: [], job: { status: "failed", snapshotIds: [partial.data.snapshots[0]!.id] } }
      });
      await check("updateSource", 200, { ...sourceCtx, body: JSON.stringify({
        ...input, configuration: { ...input.configuration, filePaths: ["README.md"] }
      }) });
      expect(await check("syncSource", 200, { ...sourceCtx, body: "{}" })).toMatchObject({
        data: { outcome: "recovered", snapshots: [], job: { status: "queued", snapshotIds: [partial.data.snapshots[0]!.id] } }
      });
      expect((await check("listSourceSnapshots", 200, sourceCtx) as { data: unknown[] }).data).toHaveLength(1);
    });

    it("keeps historical snapshots restricted when source selections change", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, { body: JSON.stringify({ email, password: demoPassword }) }));
      const maya = await login("maya@example.test");
      const jordan = await login("jordan@example.test");
      const ctx = { id: "workspace-checkout" };
      const createConnector = async (name: string) => (await check("createConnector", 201, { ...maya, ...ctx,
        body: JSON.stringify({ provider: "confluence", name, configuration: { accountLabel: "" } })
      }) as { data: { id: string } }).data.id;
      const oldConnector = await createConnector("Old connector");
      const newConnector = await createConnector("New connector");
      await delegateSource(maya, oldConnector, "https://example.test/old", "user-jordan");
      await delegateSource(maya, newConnector, "https://example.test/new", "user-jordan");
      const input = { name: "Source", type: "confluence", connectorId: oldConnector,
        configuration: { pageUrl: "https://example.test/old", space: null, pageId: null, includeChildren: false } };
      const source = await check("createSource", 201, { ...maya, ...ctx, body: JSON.stringify(input) }) as { data: { id: string } };
      const sourceCtx = { ...ctx, sourceId: source.data.id };
      await check("syncSource", 200, { ...maya, ...sourceCtx, body: "{}" });
      await check("updateSource", 200, { ...maya, ...sourceCtx, body: JSON.stringify({
        ...input, connectorId: newConnector, configuration: { ...input.configuration, pageUrl: "https://example.test/new" }
      }) });
      await check("syncSource", 200, { ...maya, ...sourceCtx, body: "{}" });
      await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "connector", resourceId: oldConnector, subjectType: "user", subjectId: "user-jordan",
        actions: ["connector:read"], effect: "deny", expiresAt: null
      }) });
      const visible = await check("listSourceSnapshots", 200, { ...jordan, ...sourceCtx }) as { data: { metadata: { resourceId: string } }[] };
      expect(visible.data.map((item) => item.metadata.resourceId)).toEqual([newConnector]);
    });

    it("creates, edits, promotes and archives versioned quick notes", async () => {
      const maya = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "maya@example.test", password: demoPassword })
      }));
      const ctx = { ...maya, id: "workspace-checkout" };
      const input = { title: "Retry observation", content: "Check retry timing", tags: ["checkout", "retry"] };
      const created = await check("createQuickNote", 201, { ...ctx, body: JSON.stringify(input) }) as
        { data: { id: string; version: number } };
      const note = { ...ctx, noteId: created.data.id };
      expect(created.data.version).toBe(1);
      expect(await check("getQuickNote", 200, note)).toMatchObject({ data: input });
      expect(await check("listQuickNotes", 200, ctx)).toMatchObject({ data: expect.arrayContaining([expect.objectContaining(input)]) });
      const changed = { ...input, content: "Updated retry timing", tags: ["updated"], expectedVersion: 1 };
      expect(await check("updateQuickNote", 200, { ...note, body: JSON.stringify(changed) }))
        .toMatchObject({ data: { content: changed.content, tags: changed.tags, version: 2 } });
      await check("updateQuickNote", 409, { ...note, body: JSON.stringify(changed) });
      await check("promoteQuickNote", 409, { ...note, body: JSON.stringify({
        collectionId: "collection-checkout", slug: "retry-note", expectedVersion: 1
      }) });
      const draft = await check("promoteQuickNote", 201, { ...note, body: JSON.stringify({
        collectionId: "collection-checkout", slug: "retry-note", expectedVersion: 2
      }) }) as { data: { id: string; status: string; publishedRevisionId: string | null; sourceNote: unknown } };
      expect(draft.data).toMatchObject({ status: "draft", publishedRevisionId: null,
        sourceNote: { id: note.noteId, version: 2 } });
      expect(await check("listDocumentRevisions", 200, { ...ctx, documentId: draft.data.id }))
        .toMatchObject({ data: [expect.objectContaining({ markdown: changed.content })] });
      expect(await check("archiveQuickNote", 200, { ...note, body: JSON.stringify({ expectedVersion: 2 }) }))
        .toMatchObject({ data: { status: "archived", version: 3 } });
      await check("promoteQuickNote", 409, { ...note, body: JSON.stringify({
        collectionId: "collection-checkout", slug: "archived-note", expectedVersion: 3
      }) });
      await check("getQuickNote", 404, { ...note, id: "workspace-engineering" });
    });

    it("enforces source note restrictions on promoted drafts and note mutations", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email, password: demoPassword })
      }));
      const maya = await login("maya@example.test");
      const sam = await login("sam@example.test");
      const jordan = await login("jordan@example.test");
      const ctx = { id: "workspace-checkout" };
      const note = { ...ctx, noteId: "note-checkout-retries" };
      const draft = await check("promoteQuickNote", 201, { ...maya, ...note, body: JSON.stringify({
        collectionId: "collection-checkout", slug: "restricted-note", expectedVersion: 1
      }) }) as { data: { id: string; currentDraftRevisionId: string } };
      const doc = { ...ctx, documentId: draft.data.id };
      await check("getDocument", 200, { ...sam, ...doc });
      await check("listDocumentRevisions", 200, { ...sam, ...doc });
      const submitted = await check("submitPublicationReview", 201, { ...maya, ...doc,
        body: JSON.stringify({ expectedRevisionId: draft.data.currentDraftRevisionId }) }) as { data: { id: string } };
      const addGrant = async (resourceType: "quick-note" | "knowledge-document", resourceId: string,
        action: "knowledge:read" | "knowledge:delete", effect: "allow" | "deny") =>
        check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
          resourceType, resourceId, subjectType: "user", subjectId: "user-sam", actions: [action], effect, expiresAt: null
        }) }) as Promise<{ data: { id: string } }>;
      await addGrant("knowledge-document", draft.data.id, "knowledge:read", "allow");
      await addGrant("quick-note", note.noteId, "knowledge:delete", "allow");
      const denied = await addGrant("quick-note", note.noteId, "knowledge:read", "deny");
      const notes = await check("listQuickNotes", 200, { ...sam, ...ctx }) as { data: { id: string }[] };
      expect(notes.data.some((item) => item.id === note.noteId)).toBe(false);
      const documents = await check("listDocuments", 200, { ...sam, ...ctx }) as { data: { id: string }[] };
      expect(documents.data.some((item) => item.id === draft.data.id)).toBe(false);
      await check("getQuickNote", 403, { ...sam, ...note });
      await check("updateQuickNote", 403, { ...sam, ...note, body: JSON.stringify({
        title: "Replacement", content: "Replacement", tags: [], expectedVersion: 1
      }) });
      await check("archiveQuickNote", 403, { ...sam, ...note, body: JSON.stringify({ expectedVersion: 1 }) });
      await check("getDocument", 403, { ...sam, ...doc });
      await check("listDocumentRevisions", 403, { ...sam, ...doc });
      await check("listDocumentPublications", 403, { ...sam, ...doc });
      expect((await check("listPublicationReviews", 200, { ...sam, ...ctx }) as { data: { id: string }[] }).data
        .some((review) => review.id === submitted.data.id)).toBe(false);
      await check("approvePublicationReview", 403, { ...sam, ...ctx, reviewId: submitted.data.id,
        body: JSON.stringify({ expectedVersion: 1 }) });
      await check("publishReview", 403, { ...sam, ...ctx, reviewId: submitted.data.id,
        body: JSON.stringify({ expectedVersion: 1 }) });
      await check("saveDocument", 403, { ...sam, ...doc, body: JSON.stringify({
        title: "Blocked", slug: "restricted-note", description: "", tags: [], markdown: "No",
        changeSummary: "", expectedRevisionId: draft.data.currentDraftRevisionId
      }) });
      const preview = JSON.stringify({ userId: "user-sam", resourceType: "knowledge-document",
        resourceId: draft.data.id, action: "knowledge:read" });
      await check("evaluatePermission", 404, { ...sam, ...ctx, body: preview });
      expect(await check("evaluatePermission", 200, { ...maya, ...ctx, body: preview }))
        .toMatchObject({ data: { allowed: false, reasonCode: "EXPLICIT_DENY" } });
      await check("getQuickNote", 403, { ...jordan, id: "workspace-engineering", noteId: note.noteId });
      const events = await check("listAuditEvents", 200, { ...maya,
        query: "?workspaceId=workspace-checkout&action=permission%3Adeny" }) as { data: { items: { outcome: string }[] } };
      expect(events.data.items.some((event) => event.outcome === "denied")).toBe(true);
      await check("approvePublicationReview", 200, { ...maya, ...ctx, reviewId: submitted.data.id,
        body: JSON.stringify({ expectedVersion: 1 }) });
      await check("publishReview", 200, { ...maya, ...ctx, reviewId: submitted.data.id,
        body: JSON.stringify({ expectedVersion: 2 }) });
      await check("listDocumentPublications", 403, { ...sam, ...doc });
      expect((await check("searchKnowledge", 200, { ...sam, ...ctx,
        body: JSON.stringify({ query: "Check retry timing", strategy: "lexical", topK: 10 }) }) as
        { data: unknown[] }).data).toEqual([]);
      await check("deleteResourceGrant", 204, { ...maya, ...ctx, grantId: denied.data.id });
      await check("getDocument", 200, { ...sam, ...doc });
      await check("listDocumentPublications", 200, { ...sam, ...doc });
      expect((await check("searchKnowledge", 200, { ...sam, ...ctx,
        body: JSON.stringify({ query: "Check retry timing", strategy: "lexical", topK: 10 }) }) as
        { data: { documentId: string }[] }).data.map((item) => item.documentId)).toContain(draft.data.id);
    });

    it("filters collection denies from document lists and rejects direct access", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email, password: demoPassword })
      }));
      const maya = await login("maya@example.test");
      const jordan = await login("jordan@example.test");
      const olivia = await login("olivia@example.test");
      const ctx = { id: "workspace-checkout" };
      await check("listCollections", 403, { ...olivia, ...ctx });
      await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-collection", resourceId: "collection-checkout", subjectType: "user", subjectId: "user-jordan",
        actions: ["knowledge:read"], effect: "deny", expiresAt: null
      }) });
      await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-document", resourceId: "document-checkout-architecture", subjectType: "user", subjectId: "user-jordan",
        actions: ["knowledge:read"], effect: "allow", expiresAt: null
      }) });
      expect((await check("listCollections", 200, { ...jordan, ...ctx }) as { data: unknown[] }).data).toEqual([]);
      expect((await check("listDocuments", 200, { ...jordan, ...ctx }) as { data: unknown[] }).data).toEqual([]);
      await check("getDocument", 403, { ...jordan, ...ctx });
      await check("listDocumentRevisions", 403, { ...jordan, ...ctx });
    });

    it("does not allow document creation through a denied parent collection", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email, password: demoPassword })
      }));
      const maya = await login("maya@example.test");
      const sam = await login("sam@example.test");
      const ctx = { id: "workspace-checkout" };
      await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-collection", resourceId: "collection-checkout", subjectType: "user", subjectId: "user-sam",
        actions: ["knowledge:update"], effect: "deny", expiresAt: null
      }) });
      await check("createDocument", 403, { ...sam, ...ctx, body: JSON.stringify({
        collectionId: "collection-checkout", title: "Blocked", slug: "blocked", description: "", tags: [],
        markdown: "Private", changeSummary: ""
      }) });
    });

    it("returns only self knowledge decisions to members and re-evaluates grant expiry", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email, password: demoPassword })
      }));
      const maya = await login("maya@example.test");
      const sam = await login("sam@example.test");
      const jordan = await login("jordan@example.test");
      const ctx = { id: "workspace-checkout" };
      const add = async (resourceType: "knowledge-collection" | "knowledge-document", resourceId: string,
        subjectId: string, effect: "allow" | "deny", expiresAt: string | null = null) =>
        check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
          resourceType, resourceId, subjectType: "user", subjectId, actions: ["knowledge:update"], effect, expiresAt
        }) });
      await add("knowledge-collection", "collection-checkout", "user-sam", "deny");
      await add("knowledge-document", "document-checkout-architecture", "user-sam", "allow");
      await add("knowledge-document", "document-checkout-architecture", "user-jordan", "allow", "2026-11-25T19:54:02.589Z");
      const input = (userId: string, resourceType: "knowledge-collection" | "knowledge-document", resourceId: string) =>
        JSON.stringify({ userId, resourceType, resourceId, action: "knowledge:update" });
      expect(await check("evaluatePermission", 200, { ...sam, ...ctx,
        body: input("user-sam", "knowledge-collection", "collection-checkout") })).toMatchObject({
        data: { allowed: false, reasonCode: "EXPLICIT_DENY", validForMs: 2000 }
      });
      expect(await check("evaluatePermission", 200, { ...sam, ...ctx,
        body: input("user-sam", "knowledge-document", "document-checkout-architecture") })).toMatchObject({
        data: { allowed: false, reasonCode: "EXPLICIT_DENY" }
      });
      expect(await check("evaluatePermission", 200, { ...jordan, ...ctx,
        body: input("user-jordan", "knowledge-document", "document-checkout-architecture") })).toMatchObject({
        data: { allowed: true, reasonCode: "EXPLICIT_ALLOW", validForMs: 2000 }
      });
      const doc = { ...ctx, documentId: "document-checkout-architecture" };
      const existing = await check("getDocument", 200, { ...jordan, ...doc }) as
        { data: { currentDraftRevisionId: string } };
      const save = JSON.stringify({ title: "Architecture", slug: "architecture", description: "", tags: [],
        markdown: "# Allowed", changeSummary: "", expectedRevisionId: existing.data.currentDraftRevisionId });
      await check("saveDocument", 403, { ...sam, ...doc, body: save });
      await check("saveDocument", 200, { ...jordan, ...doc, body: save });
      await check("evaluatePermission", 403, { ...jordan, ...ctx,
        body: input("user-sam", "knowledge-document", "document-checkout-architecture") });
      timestamp = "2026-11-25T19:54:02.089Z";
      expect(await check("evaluatePermission", 200, { ...jordan, ...ctx,
        body: input("user-jordan", "knowledge-document", "document-checkout-architecture") })).toMatchObject({
        data: { allowed: true, validForMs: 500 }
      });
      timestamp = "2026-11-25T19:54:02.589Z";
      expect(await check("evaluatePermission", 200, { ...jordan, ...ctx,
        body: input("user-jordan", "knowledge-document", "document-checkout-architecture") })).toMatchObject({
        data: { allowed: false, reasonCode: "DEFAULT_DENY" }
      });
      await check("saveDocument", 403, { ...jordan, ...doc, body: save });
      await add("knowledge-collection", "collection-checkout", "user-jordan", "allow");
      expect(await check("evaluatePermission", 200, { ...jordan, ...ctx,
        body: input("user-jordan", "knowledge-document", "document-checkout-architecture") })).toMatchObject({
        data: { allowed: true }
      });
      await add("knowledge-collection", "collection-checkout", "user-jordan", "deny");
      expect(await check("evaluatePermission", 200, { ...jordan, ...ctx,
        body: input("user-jordan", "knowledge-document", "document-checkout-architecture") })).toMatchObject({
        data: { allowed: false, reasonCode: "EXPLICIT_DENY" }
      });
      await check("createResourceGrant", 201, { ...maya, ...ctx, body: JSON.stringify({
        resourceType: "knowledge-collection", resourceId: "collection-checkout", subjectType: "user", subjectId: "user-jordan",
        actions: ["knowledge:read"], effect: "deny", expiresAt: null
      }) });
      await check("evaluatePermission", 404, { ...jordan, ...ctx,
        body: input("user-jordan", "knowledge-document", "document-checkout-architecture") });
    });

    it("requires owner, session, origin, CSRF and current generation for shared lab mutations",async()=>{
      const login = async (name:string) => session(await checkResponse("login",200,{body:JSON.stringify({email:name+"@example.test",password:demoPassword})}));
      const admin = await login("olivia"), editor = await login("alex");
      const read = async()=>apiContract.listDemoScenarios.responses[200].parse(await check("listDemoScenarios",200,admin)).data;
      const before = await read(), pin = {expectedGeneration:before.generation,expectedRevision:before.revision};
      const change = (input:object) => JSON.stringify({...pin,...input});
      for(const input of [{operation:"advance",milliseconds:1},{operation:"clear-all"},{operation:"defaults"},
          {operation:"activate",rule:{id:"indexing-failure",remaining:1}},{operation:"clear",id:"indexing-failure"}]){
        await check("changeScenarioLab",403,{...editor,body:change(input)});
      }
      const advance = change({operation:"advance",milliseconds:300000});
      await check("changeScenarioLab",403,{cookie:admin.cookie,body:advance});
      await check("changeScenarioLab",403,{...admin,body:advance,origin:"https://untrusted.invalid"});
      await check("changeScenarioLab",400,{...admin,body:change({operation:"advance",milliseconds:-1})});
      expect(await read()).toEqual(before);
      const attempted = await Promise.all([send("changeScenarioLab",{...admin,body:advance}),send("changeScenarioLab",{...admin,body:advance})]);
      expect(attempted.map(r=>r.status).sort()).toEqual([200,409]);
      expect(Date.parse((await read()).now)-Date.parse(before.now)).toBe(300000);
      await check("resetDemo",409,{...admin,body:JSON.stringify(pin)});
    });

    it("protects scenario controls and restores the selected scenario deterministically", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email, password: demoPassword })
      }));
      const admin = await login("olivia@example.test");
      const viewer = await login("jordan@example.test");
      const inventory = await check("listDemoScenarios", 200, admin) as { data: { current: string; scenarios: { id: string }[] } };
      expect(inventory.data.current).toBe("healthy");
      expect(inventory.data.scenarios).toHaveLength(16);
      expect(inventory.data.scenarios.map(s => s.id)).toContain("jira-follow-up");
      expect(inventory.data.scenarios.map(s => s.id)).toContain("lambda-investigation");
      await check("listDemoScenarios", 401);
      await check("listDemoScenarios", 403, viewer);
      await check("loadDemoScenario", 403, { ...viewer, id: "healthy", body: "{}" });
      await check("loadDemoScenario", 403, { cookie: admin.cookie, id: "healthy", body: "{}" });
      await check("loadDemoScenario", 400, { ...admin, id: "healthy", body: "{" });
      await check("loadDemoScenario", 400, { ...admin, id: "healthy", body: "{\"extra\":true}" });
      await check("loadDemoScenario", 404, { ...admin, id: "unknown", body: "{}" });
      const receipt = await checkResponse("loadDemoScenario", 204, { ...admin, id: "new-organisation", useCurrentControlPin: true });
      expect(receipt.cookies).toEqual([]);
      await check("currentUser", 401, admin);
      await check("currentUser", 401, viewer);
      const fresh = await login("olivia@example.test");
      expect(await check("listDemoScenarios", 200, fresh)).toMatchObject({ data: { current: "new-organisation" } });
      expect(await check("listWorkspaces", 200, fresh)).toMatchObject({ data: [] });
      await check("createWorkspace", 201, { ...fresh, body: JSON.stringify({ name: "Transient", type: "agent", description: "" }) });
      await check("resetDemo", 204, { ...fresh, useCurrentControlPin: true });
      const reset = await login("olivia@example.test");
      expect(await check("listDemoScenarios", 200, reset)).toMatchObject({ data: { current: "new-organisation" } });
      expect(await check("listWorkspaces", 200, reset)).toMatchObject({ data: [] });
      await check("loadDemoScenario", 204, { ...reset, id: "healthy", useCurrentControlPin: true });
      const restored = await login("olivia@example.test");
      expect((await check("listWorkspaces", 200, restored) as { data: unknown[] }).data).toHaveLength(5);
    }, 30000);

    it("enforces account management, owner safeguards, session revocation and credential reset", async () => {
      const admin = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "olivia@example.test", password: demoPassword }) }));
      const alex = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "alex@example.test", password: demoPassword }) }));
      await check("listUsers", 403, alex);
      expect(await check("updateUser", 200, { ...alex, id: "user-alex", body: JSON.stringify({ displayName: "Alex Profile" }) }))
        .toMatchObject({ data: { displayName: "Alex Profile" } });
      await check("updateUser", 403, { ...alex, id: "user-jordan", body: JSON.stringify({ displayName: "Other" }) });
      await check("updateUser", 403, { ...alex, id: "user-alex", body: JSON.stringify({ organisationRole: "organisation-owner" }) });
      await check("updateUser", 409, { ...admin, id: "user-olivia", body: JSON.stringify({ status: "disabled" }) });
      await check("updateUser", 409, { ...admin, id: "user-olivia", body: JSON.stringify({ organisationRole: "organisation-member" }) });
      await check("updateUser", 409, { ...admin, id: "user-daniel", body: JSON.stringify({ status: "suspended" }) });
      await check("resetUserCredentials", 409, { ...admin, id: "user-daniel", body: "{}" });
      await check("revokeUserSessions", 204, { ...admin, id: "user-alex", body: "{}" });
      await check("currentUser", 401, alex);
      const reset = await check("resetUserCredentials", 200, { ...admin, id: "user-alex", body: "{}" }) as { data: { temporaryPassword: string } };
      await check("login", 401, { body: JSON.stringify({ email: "alex@example.test", password: demoPassword }) });
      const replacement = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "alex@example.test", password: reset.data.temporaryPassword })
      }));
      await check("listAgents", 403, replacement);
      await check("changePassword", 200, { ...replacement, body: JSON.stringify({
        currentPassword: reset.data.temporaryPassword, newPassword: "synthetic-replacement-password"
      }) });
      const listed = JSON.stringify(await check("listUsers", 200, admin));
      const audit = JSON.stringify(await check("listAuditEvents", 200, admin));
      for (const secret of [
        demoPassword, reset.data.temporaryPassword, "synthetic-replacement-password", "passwordHash",
        admin.cookie.slice("agentcontext_session=".length), admin.csrf,
        replacement.cookie.slice("agentcontext_session=".length), replacement.csrf
      ]) {
        expect(listed).not.toContain(secret);
        expect(audit).not.toContain(secret);
      }
      await check("updateUser", 200, { ...admin, id: "user-alex", body: JSON.stringify({ status: "disabled" }) });
      await check("login", 401, { body: JSON.stringify({ email: "alex@example.test", password: "synthetic-replacement-password" }) });
    }, 30000);

    it("allows transferring organisation ownership while revoking changed users' sessions", async () => {
      const admin = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "olivia@example.test", password: demoPassword }) }));
      const alex = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "alex@example.test", password: demoPassword }) }));
      await check("updateUser", 200, { ...admin, id: "user-alex", body: JSON.stringify({ organisationRole: "organisation-owner" }) });
      await check("currentUser", 401, alex);
      const replacement = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "alex@example.test", password: demoPassword }) }));
      await check("updateUser", 200, { ...replacement, id: "user-olivia", body: JSON.stringify({ organisationRole: "organisation-member" }) });
      await check("currentUser", 401, admin);
      await check("listUsers", 200, replacement);
      await check("updateUser", 409, { ...replacement, id: "user-alex", body: JSON.stringify({ status: "suspended" }) });
    }, 20000);

    it("authorises grants and audit access with explicit-deny precedence", async () => {
      const admin = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "olivia@example.test", password: demoPassword }) }));
      const daniel = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "daniel@example.test", password: demoPassword }) }));
      const jordan = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "jordan@example.test", password: demoPassword }) }));
      await check("listResourceGrants", 403, admin);
      await check("listResourceGrants", 403, jordan);
      await check("listAuditEvents", 403, daniel);
      const input = {
        resourceType: "agent", resourceId: "agent-lambda-investigator", subjectType: "user", subjectId: "user-jordan",
        actions: ["agent:read"], effect: "deny", expiresAt: null
      };
      await check("createResourceGrant", 403, { cookie: daniel.cookie, body: JSON.stringify(input) });
      const grant = await check("createResourceGrant", 201, { ...daniel, body: JSON.stringify(input) }) as { data: { id: string } };
      expect(await check("evaluatePermission", 200, { ...daniel, body: JSON.stringify({
        userId: "user-jordan", resourceType: "agent", resourceId: "agent-lambda-investigator", action: "agent:read"
      }) })).toMatchObject({ data: { allowed: false, reasonCode: "EXPLICIT_DENY" } });
      await check("getAgent", 403, jordan);
      await check("deleteResourceGrant", 404, { ...daniel, id: "workspace-cloud", grantId: grant.data.id });
      await check("deleteResourceGrant", 204, { ...daniel, grantId: grant.data.id });
      await check("getAgent", 200, jordan);
      const events = await check("listAuditEvents", 200, { ...admin, query: "?action=resource-grant%3Aadd&limit=1" }) as
        { data: { items: { action: string }[]; total: number } };
      expect(events.data.total).toBe(1);
      expect(events.data.items[0]?.action).toBe("resource-grant:add");
      await check("listAuditEvents", 400, { ...admin, query: "?limit=0" });
    }, 30000);

    it("allows organisation administration without granting resource access and protects the last owner", async () => {
      const admin = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "olivia@example.test", password: demoPassword })
      }));
      await check("getWorkspace", 200, admin);
      await check("listMembers", 200, admin);
      await check("listAgents", 403, admin);
      await check("removeMember", 409, admin);
      await check("addMember", 201, { ...admin, body: JSON.stringify({ email: "olivia@example.test", role: "viewer" }) });
      await check("listAgents", 200, admin);
      await check("addMember", 409, { ...admin, body: JSON.stringify({ email: "olivia@example.test", role: "viewer" }) });
      await check("updateWorkspace", 400, { ...admin, body: JSON.stringify({ name: "", description: "" }) });
      await check("getWorkspace", 404, { ...admin, id: "missing-workspace" });
    }, 20000);

    it("classifies workspace access and restricts audit reads to the authorised workspace", async () => {
      const admin = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "olivia@example.test", password: demoPassword })
      }));
      const daniel = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "daniel@example.test", password: demoPassword })
      }));
      const jordan = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "jordan@example.test", password: demoPassword })
      }));
      expect(await check("listWorkspaces", 200, admin)).toMatchObject({
        data: expect.arrayContaining([expect.objectContaining({
          id: "workspace-platform", access: expect.objectContaining({ membershipRole: null, canAdminister: true, canAccessResources: false, permissions: expect.any(Array) })
        })])
      });
      expect(await check("listWorkspaces", 200, daniel)).toMatchObject({
        data: expect.arrayContaining([expect.objectContaining({
          id: "workspace-platform", access: expect.objectContaining({ membershipRole: "owner", canAccessResources: true })
        })])
      });
      const events = await check("listAuditEvents", 200, { ...daniel, query: "?workspaceId=workspace-platform" }) as
        { data: { items: { id: string; workspaceId: string | null }[] } };
      expect(events.data.items.length).toBeGreaterThan(0);
      expect(events.data.items.every((event) => event.workspaceId === "workspace-platform")).toBe(true);
      const event = events.data.items[0];
      if (!event) throw new Error("Missing workspace audit event");
      await check("getAuditEvent", 200, { ...daniel, id: event.id, query: "?workspaceId=workspace-platform" });
      await check("getAuditEvent", 403, { ...daniel, id: event.id });
      await check("getAuditEvent", 404, { ...daniel, id: event.id, query: "?workspaceId=workspace-cloud" });
      await check("listAuditEvents", 403, { ...daniel, query: "?workspaceId=workspace-checkout" });
      await check("listAuditEvents", 403, { ...jordan, query: "?workspaceId=workspace-platform" });
      await check("listAuditEvents", 200, admin);
    }, 30000);

    it("enforces collection inheritance for knowledge grant previews", async () => {
      const maya = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "maya@example.test", password: demoPassword })
      }));
      const admin = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "olivia@example.test", password: demoPassword })
      }));
      const collectionGrant = {
        resourceType: "knowledge-collection", resourceId: "collection-checkout", subjectType: "user",
        subjectId: "user-jordan", actions: ["knowledge:read"], effect: "deny", expiresAt: null
      };
      await check("createResourceGrant", 403, { ...admin, id: "workspace-checkout", body: JSON.stringify(collectionGrant) });
      await check("createResourceGrant", 404, { ...maya, id: "workspace-engineering", body: JSON.stringify(collectionGrant) });
      const deny = await check("createResourceGrant", 201, {
        ...maya, id: "workspace-checkout", body: JSON.stringify(collectionGrant)
      }) as { data: { id: string } };
      await check("createResourceGrant", 201, { ...maya, id: "workspace-checkout", body: JSON.stringify({
        ...collectionGrant, resourceType: "knowledge-document", resourceId: "document-checkout-architecture", effect: "allow"
      }) });
      const preview = {
        userId: "user-jordan", resourceType: "knowledge-document", resourceId: "document-checkout-architecture",
        action: "knowledge:read"
      };
      expect(await check("evaluatePermission", 200, { ...maya, id: "workspace-checkout", body: JSON.stringify(preview) }))
        .toMatchObject({ data: { allowed: false, reasonCode: "EXPLICIT_DENY" } });
      await check("deleteResourceGrant", 204, { ...maya, id: "workspace-checkout", grantId: deny.data.id });
      expect(await check("evaluatePermission", 200, { ...maya, id: "workspace-checkout", body: JSON.stringify(preview) }))
        .toMatchObject({ data: { allowed: true } });
    }, 30000);

    it("authenticates, enforces CSRF, rotates sessions and rejects temporary-password reuse", async () => {
      await check("currentUser", 401);
      const loggedIn = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "temporary@example.test", password: demoPassword })
      }));
      expect(await check("currentUser", 200, loggedIn)).toMatchObject({ data: { status: "invited", mustChangePassword: true } });
      const password = JSON.stringify({ currentPassword: demoPassword, newPassword: "synthetic-new-password" });
      await check("changePassword", 403, { cookie: loggedIn.cookie, csrf: "forged", body: password });
      await check("logout", 403, { cookie: loggedIn.cookie, body: "{}" });
      await check("logout", 403, { ...loggedIn, body: "{}", origin: "https://attacker.example" });
      const changed = session(await checkResponse("changePassword", 200, { ...loggedIn, body: password }));
      await check("currentUser", 401, loggedIn);
      expect(await check("currentUser", 200, changed)).toMatchObject({ data: { status: "active", mustChangePassword: false } });
      await check("login", 401, { body: JSON.stringify({ email: "temporary@example.test", password: demoPassword }) });
      await check("logout", 204, { ...changed, body: "{}" });
      await check("currentUser", 401, changed);
    }, 20000);

    it("expires sessions at their deadline and rejects viewer membership changes", async () => {
      const jordan = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "jordan@example.test", password: demoPassword })
      }));
      await check("addMember", 403, { ...jordan, body: JSON.stringify({ email: "alex@example.test", role: "owner" }) });
      await check("updateMember", 403, { ...jordan, body: JSON.stringify({ role: "viewer" }) });
      await check("removeMember", 403, jordan);
      await check("listMembers", 403, { ...jordan, id: "workspace-restricted" });
      timestamp = "2026-11-26T03:53:57.588Z";
      await check("currentUser", 200, jordan);
      timestamp = "2026-11-26T03:53:57.589Z";
      await check("currentUser", 401, jordan);
      await check("listAgents", 401, jordan);
    }, 20000);

    it("sets and clears session cookies with runtime-appropriate protections", async () => {
      const response = await checkResponse("login", 200, {
        body: JSON.stringify({ email: "daniel@example.test", password: demoPassword })
      });
      const sessionCookie = response.cookies.find((cookie) => cookie.startsWith("agentcontext_session="));
      const csrfCookie = response.cookies.find((cookie) => cookie.startsWith("agentcontext_csrf="));
      expect(sessionCookie).toContain("Path=/");
      expect(sessionCookie).toContain("SameSite=Strict");
      expect(sessionCookie).toContain("Max-Age=28800");
      expect(sessionCookie?.includes("HttpOnly")).toBe(mode === "simulated");
      expect(csrfCookie).toContain("SameSite=Strict");
      expect(csrfCookie).not.toContain("HttpOnly");
      const cleared = await checkResponse("logout", 204, { ...session(response), body: "{}" });
      expect(cleared.cookies).toHaveLength(2);
      for (const cookie of cleared.cookies) expect(cookie).toContain("Max-Age=0");
    }, 20000);

    it("uses generic login failures, rejects suspended users, and throttles", async () => {
      const wrong = await check("login", 401, { body: JSON.stringify({ email: "daniel@example.test", password: "wrong" }) });
      const missing = await check("login", 401, { body: JSON.stringify({ email: "unknown@example.test", password: "wrong" }) });
      expect(ApiError.parse(wrong).message).toBe(ApiError.parse(missing).message);
      await check("login", 401, { body: JSON.stringify({ email: "suspended@example.test", password: demoPassword }) });
      await check("login", 401, { body: JSON.stringify({ email: "daniel@example.test", password: "wrong" }) });
      await check("login", 401, { body: JSON.stringify({ email: "daniel@example.test", password: "wrong" }) });
      await check("login", 429, { body: JSON.stringify({ email: "daniel@example.test", password: "wrong" }) });
    }, 20000);

    it("ignores forged role headers, filters denied agents and blocks guessed identifiers", async () => {
      await check("listAgents", 401, { principal: "owner", cookie: "agentcontext_session=invalid" });
      const taylor = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "taylor@example.test", password: demoPassword })
      }));
      const agents = await check("listAgents", 200, { ...taylor, principal: "owner" }) as { data: { id: string }[] };
      expect(agents.data.map((item) => item.id)).not.toContain("agent-lambda-investigator");
      await check("getAgent", 403, { ...taylor, principal: "owner" });
      await check("getAgent", 403, { ...taylor, id: "workspace-restricted", agentId: "agent-restricted-auditor", principal: "owner" });
      await check("createAgent", 403, {
        ...taylor, principal: "owner", body: JSON.stringify({ name: "Escalation", archetype: "workflow" })
      });
    }, 20000);

    it("creates and reads workspace-scoped state, then resets ids and seed", async () => {
      const initial = await check("listAgents", 200, { principal: owner }) as { data: { id: string }[] };
      const body = JSON.stringify({ name: "New Agent", archetype: "workflow" });
      const first = await check("createAgent", 201, { principal: owner, body }) as { data: { id: string; workspaceId: string } };
      expect(first.data.workspaceId).toBe("workspace-platform");
      expect((await check("listAgents", 200, { principal: owner }) as { data: unknown[] }).data).toHaveLength(initial.data.length + 1);
      await check("resetDemo", 204, { principal: owner, useCurrentControlPin: true });
      expect((await check("listAgents", 200, { principal: owner }) as { data: unknown[] }).data).toHaveLength(initial.data.length);
      const second = await check("createAgent", 201, { principal: owner, body }) as { data: { id: string } };
      expect(second.data.id).toBe(first.data.id);
    }, 20000);

    it("rejects missing and invalid identities on protected operations", async () => {
      for (const operation of ["listAgents", "createAgent", "resetDemo"] as const) {
        for (const identity of [undefined, "invalid"]) {
          const options = { ...(identity ? { principal: identity } : {}), ...(operation === "listAgents" ? {} : { body: "{}" }) };
          expect(ApiError.parse(await check(operation, 401, options)).code).toBe("UNAUTHORIZED");
        }
      }
    });

    it("distinguishes read, create and reset permissions", async () => {
      const login = async (name: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: `${name}@example.test`, password: demoPassword })
      }));
      const viewer = await login("jordan");
      const editor = await login("alex");
      const workspaceOwner = await login("daniel");
      await check("listAgents", 200, viewer);
      await check("listAgents", 403, { ...viewer, id: "workspace-restricted" });
      await check("createAgent", 403, { ...viewer, body: JSON.stringify({ name: "Denied", archetype: "workflow" }) });
      await check("createAgent", 201, { ...editor, body: JSON.stringify({ name: "Editor", archetype: "workflow" }) });
      await check("resetDemo", 403, { ...editor, body: "{}" });
      expect((await check("listAgents", 200, workspaceOwner) as { data: unknown[] }).data).toHaveLength(3);
      expect((await check("listAgents", 200, { ...workspaceOwner, id: "workspace-restricted" }) as { data: unknown[] }).data).toHaveLength(1);
    });

    it("returns missing workspace and duplicate errors", async () => {
      const credentials = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "daniel@example.test", password: demoPassword })
      }));
      await check("listAgents", 404, { ...credentials, id: "missing" });
      await check("createAgent", 404, { ...credentials, id: "missing", body: JSON.stringify({ name: "Test", archetype: "workflow" }) });
      await check("createAgent", 409, { ...credentials, body: JSON.stringify({ name: "lambda investigator", archetype: "workflow" }) });
    });

    it("rejects invalid and malformed JSON consistently", async () => {
      const agentOwner = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "daniel@example.test", password: demoPassword })
      }));
      const organisationOwner = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "olivia@example.test", password: demoPassword })
      }));
      for (const operation of ["createAgent", "resetDemo"] as const) {
        const credentials = operation === "createAgent" ? agentOwner : organisationOwner;
        expect(ApiError.parse(await check(operation, 400, { ...credentials, body: "{" })).message).toBe("Request body must be valid JSON");
        expect(ApiError.parse(await check(operation, 400, { ...credentials, body: "" })).message).toBe("Request body must be valid JSON");
        await check(operation, 400, { ...credentials, body: "null" });
        await check(operation, 400, { ...credentials, body: "[]" });
      }
      await check("createAgent", 400, { ...agentOwner, body: JSON.stringify({ name: "", archetype: "workflow" }) });
      await check("resetDemo", 400, { ...organisationOwner, body: JSON.stringify({ extra: true }) });
    });

    it("distinguishes unsupported media types and oversized requests", async () => {
      const agentOwner = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "daniel@example.test", password: demoPassword })
      }));
      const organisationOwner = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "olivia@example.test", password: demoPassword })
      }));
      for (const operation of ["createAgent", "resetDemo"] as const) {
        const credentials = operation === "createAgent" ? agentOwner : organisationOwner;
        expect(ApiError.parse(await check(operation, 415, {
          ...credentials, body: "{}", contentType: "application/xml"
        })).code).toBe("UNSUPPORTED_MEDIA_TYPE");
        expect(ApiError.parse(await check(operation, 413, {
          ...credentials, body: `"${"x".repeat(1024 * 1024)}"`
        })).code).toBe("PAYLOAD_TOO_LARGE");
        expect(ApiError.parse(await check(operation, 413, {
          ...credentials, body: "x".repeat(1024 * 1024 + 1), contentType: "application/xml"
        })).code).toBe("PAYLOAD_TOO_LARGE");
      }
    });

    it("returns request-specific ids and validates internal errors", async () => {
      const first = ApiError.parse(await check("listAgents", 401));
      const second = ApiError.parse(await check("listAgents", 401));
      expect(first.requestId).not.toBe(second.requestId);
      failClock = true;
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        expect(ApiError.parse(await check("health", 500)).code).toBe("INTERNAL");
        expect(log).toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });

    if (mode === "mock") {
      it("fails closed for unhandled requests", async () => {
        await expect(fetch("http://agentcontext.test/api/v1/unhandled")).rejects.toThrow();
      });
    }
  });
}
