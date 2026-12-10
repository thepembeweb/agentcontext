import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { request as forwardHttp, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer } from "node:https";
import { mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprint, IamState, PersistenceError, type ExecutionAuthority, type SyntheticConfluenceReviewEntitlements } from "@agentcontext/adapters-mongodb";
import { atlassianFixtureConsentPath } from "@agentcontext/contracts";
import { jiraTaskCreationOAuthProfile } from "@agentcontext/contracts/atlassian-onboarding";
import { independentJiraTaskCreation, isIndependentJiraTaskCreation } from "@agentcontext/domain";
import { fenceCurrentPermission } from "../../api/src/current-iam";
import { openDurableIam } from "../../api/src/durable-iam";
import { ScryptPasswordHasher } from "../../api/src/security";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { composeAtlassianOnboarding } from "../src/atlassian/onboarding";
import { createAtlassianManagementHandler, matchesAtlassianManagementPath } from "../src/atlassian/management";
import { clock, openFixture, testProvider } from "./fixture";
import { browserOAuthCode, browserOAuthSecret, createAtlassianBrowserProvider, recoveryProject } from "./atlassian-browser-provider";

function port(name: string) {
  const value = Number(process.env[name]);
  if (!Number.isInteger(value) || value < 1024 || value > 65535) throw new Error("Invalid browser fixture port");
  return value;
}

if (process.env.AGENTCONTEXT_ATLASSIAN_BROWSER !== "true" || process.env.AGENTCONTEXT_TEST_STACK !== "m611a" ||
    process.env.AGENTCONTEXT_MONGO_TEST !== "local-replica") throw new Error("The disposable Atlassian browser fixture is required");

const edgePort = port("AGENTCONTEXT_ATLASSIAN_BROWSER_PORT"), vitePort = port("AGENTCONTEXT_ATLASSIAN_VITE_PORT");
const origin = "https://127.0.0.1:" + edgePort, callbackPath = "/oauth/atlassian/callback";
const password = "Synthetic-atlassian-browser-2026!";
const keyId = "fixture-v1";
const directory = await mkdtemp(join(tmpdir(), "ac-atlassian-browser-"));
const keyFile = join(directory, "tls-key.pem"), certFile = join(directory, "tls-cert.pem");
const stop = new AbortController();
let fixture: Awaited<ReturnType<typeof openFixture>> | undefined;
let ordinary: Awaited<ReturnType<typeof openDurableIam>> | undefined;
let edge: ReturnType<typeof createServer> | undefined;
let worker: Awaited<ReturnType<typeof composeAtlassianOnboarding>> | undefined;

async function close() {
  stop.abort();
  try {
    if (edge) {
      edge.closeAllConnections();
      await new Promise<void>((resolve, reject) => edge!.close(error => error ? reject(error) : resolve()));
    }
    await worker?.drain();
  } finally {
    try { await ordinary?.close(); }
    finally {
      try { await fixture?.close(); }
      finally {
        for (const file of [keyFile, certFile, join(directory, keyId)]) {
          await unlink(file).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
        }
        await rmdir(directory);
      }
    }
  }
}

function forward(destination: URL, request: IncomingMessage, reply: ServerResponse) {
  const upstream = forwardHttp(destination, {
    method: request.method,
    headers: { ...request.headers, host: destination.host, connection: "close", "x-forwarded-proto": "https" }
  }, response => {
    reply.writeHead(response.statusCode ?? 502, response.headers);
    response.pipe(reply);
  });
  upstream.on("error", () => { if (!reply.headersSent) reply.writeHead(502).end(); else reply.destroy(); });
  reply.once("close", () => upstream.destroy());
  request.pipe(upstream);
}

try {
  execFileSync(process.env.AGENTCONTEXT_ATLASSIAN_OPENSSL ?? "openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyFile, "-out", certFile],
    { stdio: "ignore", windowsHide: true });
  if (testProvider === "mongodb") {
    await writeFile(join(directory, keyId), createHash("sha256").update(directory).digest(), { flag: "wx", mode: 0o400 });
    process.env.SECRET_DEPLOYMENT_ID = "test";
    process.env.SECRET_KEY_DIRECTORY = directory;
    process.env.SECRET_ACTIVE_KEY_ID = keyId;
  }
  const f = fixture = await openFixture();
  const hasher = new ScryptPasswordHasher(), passwordHash = await hasher.hash(password);
  const timestamp = clock.now().toISOString();
  const knowledgeId = "workspace-delivery";
  const fixtureReviewGrant = "delivery-fixture-reviewer";
  const jira = independentJiraTaskCreation;
  await f.runtime.transaction("atlassian-browser-personas", async tx => {
    const organisationId = f.actor.organisationId, state = new IamState(tx, organisationId);
    const workspaceId = f.actor.workspaceId, requester = f.actor.principalId;
    await tx.collection("iam_organisations").updateOne({ id: organisationId }, { $set: {
      "connectorPolicy.allowIndependentJiraTaskCreation": true, "connectorPolicy.revision": 1
    } });
    await state.insert("exec_definitions", { organisationId, workspaceId, schemaVersion: 1, kind: "tool",
      value: { ...jira.tool, name: "Create Jira Task", description: "Prepare the exact foreground Jira Task",
        inputSchema: jira.inputSchema, outputSchema: jira.outputSchema, createdAt: timestamp, createdBy: requester,
        status: "active", capabilities: ["external-write"], connectorRequirement: { providerId: "jira", capabilities: [jira.capability] },
        sideEffect: jira.effect, maxAttempts: 1, timeoutMs: 30_000 } });
    const policy = { organisationId, workspaceId, schemaVersion: 1, epoch: 1, value: {
      id: "jira-browser-review-policy", name: "Require independent approval for fixture Jira Tasks", organisationId, workspaceId,
      subject: { kind: "members" }, tool: { kind: "exact", ...jira.tool }, scope: { kind: "any" },
      agentProfileId: null, effect: "approval-required", status: "active", revision: 1, expiresAt: null,
      createdAt: timestamp, updatedAt: timestamp, createdBy: requester, updatedBy: requester
    } };
    await state.insert("exec_policies", policy);
    await state.insert("exec_policy_current", policy);
    await tx.collection("workspace_modes").updateOne({ organisationId, workspaceId },
      { $set: { mode: "independent" } });
    await state.insert("iam_workspaces", { organisationId, schemaVersion: 1, id: knowledgeId, name: "Delivery knowledge",
      nameKey: "delivery knowledge", description: "", type: "knowledge", publicationPolicy: "require-independent-reviewer",
      createdBy: f.actor.principalId, createdAt: timestamp, updatedAt: timestamp });
    await tx.collection("browser_confluence_entitlements").insertOne({ id: fixtureReviewGrant, organisationId,
      workspaceId: knowledgeId, reviewerId: f.second.principalId, purpose: "publication-review", active: true,
      version: 1, fence: 0, validUntil: clock.now().getTime() + 3_600_000 });
    await state.insert("workspace_modes", { organisationId, schemaVersion: 1, workspaceId: knowledgeId, mode: "independent",
      generation: 1, revision: 1, fence: 1, dependencyRevision: 1, authorityRevision: 1, status: "active" });
    for (const userId of [f.actor.principalId, f.second.principalId]) {
      await tx.collection("iam_credentials").updateOne({ organisationId, userId }, { $set: { passwordHash } });
      await state.insert("iam_memberships", { organisationId, schemaVersion: 1, workspaceId: knowledgeId,
        id: "delivery-" + userId, userId, status: "active", role: "owner", createdBy: f.actor.principalId,
        createdAt: timestamp, updatedAt: timestamp });
    }
  });

  let sequence = 0;
  const ids = { next: (prefix: string) => prefix + "-browser-" + ++sequence };
  const digest = (input: string) => createHash("sha256").update(f.database + "/" + input).digest();
  const redirectUri = origin + callbackPath;
  const jiraExecutionAuthority: ExecutionAuthority = {
    async check(tx, actor, execution, purpose) {
      const workspaceId = actor.workspaceId, [bound] = execution.compositionSnapshot.tools;
      const mode = await new IamState(tx, actor.organisationId).one("workspace_modes", { workspaceId, mode: "independent", status: "active" });
      if (!mode || execution.trigger || execution.compositionSnapshot.graph.id !== "graph-atlassian-jira-task" ||
          !bound?.connectorId || !isIndependentJiraTaskCreation(bound.tool)) throw new PersistenceError("not_found");
      const action = purpose === "review" || purpose === "observe" || purpose === "result" ? "agent:read" : "agent:execute";
      const { pin } = await fenceCurrentPermission(tx, actor, action, async () => ({
        scope: { resource: { type: "agent", id: execution.agentProfileId, workspaceId } }, value: null
      }), clock, [
        { action: action === "agent:read" ? "tool:read" : "tool:execute",
          scope: { resource: { type: "tool", id: bound.tool.id, workspaceId } } },
        { action: "connector:read", scope: { resource: { type: "connector", id: bound.connectorId, workspaceId } } }
      ]);
      return { revision: pin.revision, validUntil: pin.validUntil, role: pin.role };
    }
  };
  const observations = { pageProfileExchanges: 0 };
  const transaction = f.runtime.transaction.bind(f.runtime);
  let interruptRetirement = true;
  f.runtime.transaction = (name, body, isolation, budget) => {
    if (name === "atlassian-retirement-visit" && interruptRetirement) {
      // Stop after the checked retirement request is durable, before cleanup begins.
      interruptRetirement = false;
      return Promise.reject(new PersistenceError("conflict"));
    }
    return transaction(name, body, isolation, budget);
  };
  worker = await composeAtlassianOnboarding(f.runtime, f.runtime, clock, ids, {
    currentApplication: () => ({ id: "browser-fixture", revision: 1, applicationId: "agentcontext-browser-fixture",
      clientId: "fixture-browser-client", redirectUri, profiles: ["jira", jiraTaskCreationOAuthProfile, "confluence-pages", "confluence-trees-v1"],
      clientSecretReference: "fixture-browser-reference", grantRegistryDatabase: f.database }),
    readClientSecret: async reference => {
      if (reference !== "fixture-browser-reference") throw new Error("Unknown fixture app");
      return browserOAuthSecret;
    },
    entropy: () => digest("state-" + ++sequence), receiptKey: digest("receipt"),
    send: createAtlassianBrowserProvider(redirectUri, observations, async () =>
      !!await f.db.collection("atlassian_connector_setups").findOne({ organisationId: f.actor.organisationId,
        "data.ownership.workspaceId": f.actor.workspaceId, "data.selection.projectIds": recoveryProject.id }, { projection: { _id: 1 } })),
    signal: stop.signal, operationalFixtures: true, jiraExecutionAuthority,
    env: { ...process.env, SECRET_MANAGEMENT_PROVIDER: testProvider, CREDENTIAL_PROVIDER_MODE: "local-test",
      CREDENTIAL_REGION: "us-east-1", CREDENTIAL_AWS_ACCOUNT: "123456789012", CREDENTIAL_NAMESPACE: "test" }
  });
  if (!worker.knowledge) throw new Error("Protected source channel did not compose");
  const handle = createAtlassianManagementHandler({ organisationId: f.actor.organisationId, ids, workload: worker,
    fixtureAuthorizationCode: profile => browserOAuthCode + "-" + profile });
  const reviewEntitlements: SyntheticConfluenceReviewEntitlements = async (tx, query) => {
    const grant = await tx.collection("browser_confluence_entitlements").updateAndRead({
      id: fixtureReviewGrant, organisationId: query.organisationId, workspaceId: query.workspaceId,
      reviewerId: query.reviewerId, purpose: query.purpose, active: true
    }, { $inc: { fence: 1 } });
    // The configured synthetic reviewer grant is narrowed to the exact canonical revision binding.
    return grant && { id: fingerprint([grant.id, query.reviewId, query.binding]),
      version: grant.version as number, validUntil: grant.validUntil as number };
  };
  ordinary = await openDurableIam(testSettings(f.database), { organisationId: f.actor.organisationId, origin,
    clock, ids, hasher, trustLoopbackProxy: true, knowledge: { confluenceSources: worker.knowledge,
      syntheticConfluenceReviewEntitlements: reviewEntitlements } });
  const ordinaryOrigin = await ordinary.app.listen({ host: "127.0.0.1", port: 0 });
  const tls = { key: await readFile(keyFile), cert: await readFile(certFile), minVersion: "TLSv1.2" as const };
  const facade = createServer(tls, (request, reply) => {
    const raw = request.url;
    if (request.headers.host !== new URL(origin).host || !raw?.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) {
      reply.writeHead(404).end();
      return;
    }
    const path = raw.split("?", 1)[0]!;
    if (path === "/__atlassian-browser/ready" && request.method === "GET") {
      reply.writeHead(200, { "cache-control": "no-store" }).end("ready");
    } else if (path === "/__atlassian-browser/observations" && request.method === "GET") {
      reply.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(observations));
    } else if (matchesAtlassianManagementPath(path) || path === callbackPath || path === atlassianFixtureConsentPath) {
      handle(request, reply);
    } else if (request.method === "GET" && /^\/api\/v1\/workspaces\/[^/]+\/(notifications|agents)$/u.test(path)) {
      // Agent catalogue and notification backends are absent from this fixture.
      reply.writeHead(404, { "content-type": "application/json", "cache-control": "no-store" })
        .end(JSON.stringify({ code: "NOT_FOUND", message: "Resource not found", requestId: ids.next("request") }));
    } else if (path.startsWith("/api/v1/")) {
      const upstream = new URL(raw, ordinaryOrigin);
      if (upstream.origin !== ordinaryOrigin) { reply.writeHead(404).end(); return; }
      forward(upstream, request, reply);
    } else {
      const upstream = new URL("http://127.0.0.1:" + vitePort);
      upstream.pathname = path;
      upstream.search = new URL(raw, origin).search;
      forward(upstream, request, reply);
    }
  });
  await new Promise<void>((resolve, reject) => facade.once("error", reject).listen(edgePort, "127.0.0.1", resolve));
  edge = facade;
} catch (error) {
  await close();
  throw error;
}

function shutdown() {
  void close().catch(() => { process.exitCode = 1; });
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
