import { afterEach, beforeEach, expect, it } from "vitest";
import { apiContract, type GitHubManagementCommand } from "@agentcontext/contracts";
import { demoPassword } from "@agentcontext/demo-runtime";
import { buildServer } from "./server";

let app: Awaited<ReturnType<typeof buildServer>>;
beforeEach(async () => { app = await buildServer(undefined, { bootstrapOwner: null }); });
afterEach(async () => { await app.close(); });

async function login(email: string) {
  const result = await app.inject({ method: "POST", url: apiContract.login.path, payload: { email, password: demoPassword } });
  expect(result.statusCode).toBe(200);
  const cookie = result.cookies.map(({ name, value }) => name + "=" + value).join("; ");
  return { cookie, "x-csrf-token": result.cookies.find(item => item.name === "agentcontext_csrf")!.value };
}

it("requires scoped setup authority and CSRF, and recovers an identical create", async () => {
  const headers = await login("olivia@example.test");
  const url = apiContract.createGitHubSetup.path;
  const payload = { authentication: "github-installation", operationId: "app-setup" };
  const first = await app.inject({ method: "POST", url, headers, payload });
  expect(first.statusCode).toBe(201);
  const { data } = apiContract.createGitHubSetup.responses[201].parse(first.json());
  expect(data).toMatchObject({ progress: "awaiting_material", selected: [], shares: [] });
  const repeated = await app.inject({ method: "POST", url, headers, payload });
  expect(repeated.json()).toEqual(first.json());
  expect((await app.inject({ method: "POST", url, headers: { cookie: headers.cookie }, payload })).statusCode).toBe(403);
  const low = await login("alex@example.test");
  expect((await app.inject({ method: "GET", url, headers: low })).statusCode).toBe(403);
  expect((await app.inject({ method: "POST", url, headers, payload: { ...payload, installationId: 33 } })).statusCode).toBe(400);
});

it("keeps callback state tied to the issuing session and exact installation, and rejects stale selection", async () => {
  const headers = await login("olivia@example.test");
  const created = await app.inject({ method: "POST", url: apiContract.createGitHubSetup.path, headers,
    payload: { authentication: "github-installation", operationId: "app-callback" } });
  const { data } = apiContract.createGitHubSetup.responses[201].parse(created.json());
  const url = apiContract.operateGitHubSetup.path.replace(":connectorId", data.id);
  const operate = (payload: GitHubManagementCommand, session = headers) => app.inject({ method: "POST", url, headers: session, payload });
  const admitted = await operate({ operation: "admit-app", setupRevision: data.setupRevision, accessRevision: data.accessRevision });
  const admittedView = apiContract.operateGitHubSetup.responses[200].parse(admitted.json()).data;
  if (admittedView.kind !== "status") throw new Error("expected setup");
  const { setupRevision, accessRevision } = admittedView.setup;
  const started = await operate({ operation: "begin-installation", setupRevision, accessRevision });
  const launch = apiContract.operateGitHubSetup.responses[200].parse(started.json()).data;
  if (launch.kind !== "fixture-installation") throw new Error("expected fixture");
  const complete = { operation: "complete-installation" as const, state: launch.state, installationId: launch.installationId };
  expect((await operate(complete, await login("olivia@example.test"))).statusCode).toBe(404);
  expect((await operate({ ...complete, installationId: launch.installationId + 1 })).statusCode).toBe(404);
  const accepted = await operate(complete);
  expect(accepted.statusCode).toBe(200);
  expect((await operate(complete)).json()).toEqual(accepted.json());
  expect((await operate({ operation: "select", setupRevision, accessRevision, repositoryIds: [60] })).statusCode).toBe(409);
});

it("requires workspace scope for protected PAT admission and redacts rejected material", async () => {
  const headers = await login("maya@example.test");
  const workspace = "workspace-checkout";
  const url = apiContract.createGitHubSetup.path + "?workspaceId=" + workspace;
  const created = await app.inject({ method: "POST", url, headers, payload: {
    authentication: "github-fine-grained-token", operationId: "personal-setup", expiresAt: Date.now() + 600_000
  } });
  expect(created.statusCode).toBe(201);
  const { data } = apiContract.createGitHubSetup.responses[201].parse(created.json());
  const patPath = apiContract.submitGitHubPat.path.replace(":connectorId", data.id);
  const protectedPath = patPath + "?workspaceId=" + workspace;
  const payload = { token: "github_pat_" + "fixture".repeat(5), setupRevision: data.setupRevision, accessRevision: data.accessRevision };
  expect((await app.inject({ method: "POST", url: patPath, headers, payload })).statusCode).toBe(400);
  expect((await app.inject({ method: "POST", url: protectedPath, headers: { ...headers, origin: "https://other.example.test" }, payload })).statusCode).toBe(403);
  expect((await app.inject({ method: "POST", url: protectedPath, headers, payload: { ...payload, setupRevision: data.setupRevision + 1 } })).statusCode).toBe(409);
  const oversized = await app.inject({ method: "POST", url: protectedPath, headers, payload: { ...payload, token: "x".repeat(9000) } });
  expect(oversized.statusCode).toBe(413);
  const stable = await app.inject({ method: "POST", url: protectedPath, headers, payload });
  expect(stable.statusCode).toBe(200);
  expect(apiContract.submitGitHubPat.responses[200].parse(stable.json()).data.progress).toBe("selecting");
  expect(stable.body).not.toContain(payload.token);
});
