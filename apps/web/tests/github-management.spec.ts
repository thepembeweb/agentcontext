import { apiContract } from "@agentcontext/contracts";
import { expect, test, type Page } from "@playwright/test";
import { login, logout, navigate } from "./management-journeys";
import { waitForAppReady } from "./readiness";
import { request, root as agentPath } from "./trigger-journeys";

const knowledgePath = "/api/v1/workspaces/workspace-engineering";
const selectWorkspace = (page: Page, id: string) =>
  page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption(id);

async function publishFixtureSnapshot(page: Page, sourceId: string, jobId: string) {
  const refinementPath = knowledgePath + "/refinement/sessions";
  const started = apiContract.createRefinementSession.responses[201].parse((await request(page, refinementPath, {
    ingestionJobId: jobId, title: "Fixture runbook refinement", objective: "Service ownership and recovery checks"
  })).body).data;
  const session = refinementPath + "/" + started.session.id;
  const draft = apiContract.generateRefinementDraft.responses[200].parse((await request(page, session + "/generate-draft", {
    expectedVersion: started.version
  })).body).data;
  const reviewed = apiContract.reviewRefinementDraft.responses[200].parse((await request(page, session + "/complete", {
    expectedVersion: draft.version
  })).body).data;
  const collection = apiContract.createCollection.responses[201].parse((await request(page, knowledgePath + "/collections", {
    name: "GitHub fixture evidence", description: "", tags: [], reviewIntervalDays: null
  })).body).data;
  const document = apiContract.convertRefinementSession.responses[201].parse((await request(page, session + "/convert", {
    collectionId: collection.id, title: "Fixture service ownership and recovery", slug: "fixture-ownership-and-recovery",
    description: "", tags: [], changeSummary: "Refined repository 61 documentation", expectedVersion: reviewed.version
  })).body).data;
  for (const [resourceType, resourceId] of [["knowledge-document", document.id], ["knowledge-collection", collection.id],
    ["knowledge-source", sourceId]] as const) {
    const granted = await request(page, knowledgePath + "/resource-grants", {
      resourceType, resourceId, subjectType: "user", subjectId: "user-sam", actions: ["knowledge:publish"],
      effect: "allow", expiresAt: null
    });
    expect(granted.status).toBe(201);
  }
  const review = apiContract.submitPublicationReview.responses[201].parse((await request(page, knowledgePath + "/documents/" + document.id + "/review", {
    expectedRevisionId: document.currentDraftRevisionId
  })).body).data;
  await logout(page);
  await login(page, "sam");
  const publication = knowledgePath + "/publication-reviews/" + review.id;
  const approved = apiContract.approvePublicationReview.responses[200].parse((await request(page, publication + "/approve", {
    expectedVersion: review.version
  })).body).data;
  expect((await request(page, publication + "/publish", { expectedVersion: approved.version })).status).toBe(200);
  const found = apiContract.searchKnowledge.responses[200].parse((await request(page, knowledgePath + "/search", {
    query: "service ownership and recovery", strategy: "lexical", topK: 10
  })).body).data.find(hit => hit.documentId === document.id);
  if (!found) throw new Error("Published fixture citation unavailable");
  const citation = knowledgePath + "/documents/" + document.id + "/revisions/" + found.revisionId + "/chunks/" + found.chunkId + "/citation";
  expect((await request(page, citation)).status).toBe(200);
  return citation;
}

test("uses one Managed App for a repository agent and a Knowledge Source, then revokes the Agent share", async ({ page }, info) => {
  await page.goto("/");
  await waitForAppReady(page, info.project.name);
  await login(page, "olivia");
  await navigate(page, "Organisation");
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "Managed GitHub App" }) }).last();
  const action = (name: string) => panel.getByRole("button", { name, exact: true });
  await action("Create GitHub setup").click();
  await action("Load approved App credential").click();
  await action("Begin fixture installation").click();
  await action("Confirm installation").click();
  await action("Discover repositories").click();
  await panel.getByRole("group", { name: "Repository selection" }).getByRole("checkbox", { name: "fixture-org/checkout" }).check();
  await panel.getByRole("group", { name: "Repository selection" }).getByRole("checkbox", { name: "fixture-org/runbooks" }).check();
  await action("Save repository selection").click();
  await action("Verify selected repositories").click();
  await panel.getByLabel("Share workspace").selectOption("workspace-platform");
  await panel.getByRole("group", { name: "Workspace repositories" }).getByRole("checkbox", { name: "fixture-org/checkout" }).check();
  await action("Enroll workspace").click();
  await action("Activate GitHub connector").click();
  await expect(panel.getByRole("status").filter({ hasText: "Active · 2 selected" })).toBeVisible();
  const setupId = (await panel.getByRole("heading", { name: /^GitHub setup / }).innerText()).slice("GitHub setup ".length);
  await panel.getByLabel("Share workspace").selectOption("workspace-engineering");
  await panel.getByRole("group", { name: "Workspace repositories" }).getByRole("checkbox", { name: "fixture-org/runbooks" }).check();
  await action("Enroll workspace").click();
  await expect(panel.getByText("Workspace scope active")).toBeVisible();

  await logout(page);
  await login(page, "daniel");
  await selectWorkspace(page, "workspace-platform");
  await navigate(page, "Agent Builder");
  await page.getByRole("button", { name: "Choose GitHub Repository Investigation v1" }).click();
  await page.getByLabel("Profile name").fill("Managed repository reader");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByLabel("Eligible GitHub connector").selectOption(setupId);
  await expect(page.getByLabel("Authorized GitHub repository").locator("option")).toHaveCount(2);
  await page.getByLabel("Authorized GitHub repository").selectOption("60");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("button", { name: "Validate configuration", exact: true }).click();
  const publication = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(agentPath + "/agent-profiles"));
  await page.getByRole("button", { name: "Create agent", exact: true }).click();
  const published = await publication;
  expect(published.status()).toBe(200);
  const profile = apiContract.publishAgentProfile.responses[200].parse(await published.json()).data;
  expect(profile.currentVersionId).toBeTruthy();
  // A background access refresh can leave the wizard's receipt unconfirmed after publication.
  await navigate(page, "My Agents");
  await page.getByLabel("Agent profile").selectOption(profile.id);
  const saved = apiContract.getProfileConfiguration.responses[200].parse(
    (await request(page, agentPath + "/agents/" + profile.id + "/configuration")).body
  ).data;
  expect(saved.profile.currentVersionId).toBe(profile.currentVersionId);
  expect(saved.versions).toEqual(expect.arrayContaining([expect.objectContaining({
    id: profile.currentVersionId, sourceTemplate: { id: "github-repository-investigation", version: 1 },
    configuration: expect.objectContaining({ connectorBindings: [expect.objectContaining({ connectorId: setupId, resourceIds: ["60"] })] })
  })]));
  await page.getByLabel("Question", { exact: true }).fill("Inspect the repository structure and summarize docs/README.md.");
  const startedRun = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(agentPath + "/agent-executions"));
  await page.getByRole("button", { name: "Send question", exact: true }).click();
  const run = apiContract.startAgentRun.responses[202].parse(await (await startedRun).json()).data;
  expect(run).toMatchObject({ agentProfileId: profile.id, profileVersion: 1, kind: "repositoryQuestion" });
  await expect(page.getByRole("heading", { name: "Synthetic GitHub repository investigation" })).toBeVisible();
  await expect(page.getByText("Checkout separates request handling", { exact: false })).toBeVisible();
  await expect(page.getByText("fixture-org/checkout · Repository 60")).toBeVisible();

  await logout(page);
  await login(page, "maya");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-engineering");
  await navigate(page, "Knowledge Sources");
  await page.getByLabel("Source type").selectOption("git");
  await page.getByLabel("Source name").fill("Managed repository README");
  await page.getByRole("combobox", { name: "Connector", exact: true }).selectOption(setupId);
  await page.getByLabel("Shared resource").selectOption("61");
  await page.getByLabel("Branch, tag or commit").fill("main");
  await page.getByLabel("Directory").fill("docs");
  await page.getByLabel("File paths, comma-separated").fill("docs/README.md");
  await page.getByRole("button", { name: "Create source", exact: true }).click();
  const synced = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/sync"));
  await page.getByRole("button", { name: "Synchronize saved source", exact: true }).click();
  const sync = apiContract.syncSource.responses[200].parse(await (await synced).json()).data;
  if (!sync.job) throw new Error("Fixture ingestion job unavailable");
  await expect(page.getByText("Snapshots created; ingestion job queued.")).toBeVisible();
  await page.getByRole("button", { name: "Run ingestion", exact: true }).click();
  await expect(page.getByText("completed · completed · 100%")).toBeVisible();
  const citation = await publishFixtureSnapshot(page, sync.job.sourceId, sync.job.id);

  await logout(page);
  await login(page, "olivia");
  await navigate(page, "Organisation");
  await panel.getByRole("button", { name: new RegExp(setupId) }).click();
  await panel.getByLabel("Share workspace").selectOption("workspace-platform");
  await panel.getByRole("group", { name: "Workspace repositories" }).getByRole("checkbox", { name: "Repository 60" }).uncheck();
  await action("Restrict workspace share").click();
  await expect(panel.getByText("Workspace scope revoked")).toBeVisible();
  await panel.getByLabel("Share workspace").selectOption("workspace-engineering");
  await panel.getByRole("group", { name: "Workspace repositories" }).getByRole("checkbox", { name: "Repository 61" }).uncheck();
  await action("Restrict workspace share").click();
  await expect(panel.getByText("Workspace scope revoked")).toBeVisible();
  await logout(page);
  await login(page, "daniel");
  const result = agentPath + "/agent-executions/" + run.id + "/repository-investigation";
  expect((await request(page, result)).status).toBe(404);
  expect((await request(page, agentPath + "/agent-executions", {
    agentProfileId: run.agentProfileId, repositoryQuestion: { question: "Can you still inspect README?" }, idempotencyKey: "withdrawn-fixture"
  })).status).toBeGreaterThanOrEqual(400);
  await logout(page);
  await login(page, "maya");
  await selectWorkspace(page, "workspace-engineering");
  expect((await request(page, citation)).status).toBe(404);
  expect((await request(page, knowledgePath + "/sources/" + sync.job.sourceId + "/sync", {})).status).toBeGreaterThanOrEqual(400);
});

test("creates and activates an Independent connector without collecting a real token", async ({ page }, info) => {
  await page.goto("/");
  await waitForAppReady(page, info.project.name);
  await login(page, "maya");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
  await navigate(page, "Workspace settings");
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "Independent GitHub connector" }) }).last();
  const action = (name: string) => panel.getByRole("button", { name, exact: true });
  const expiration = new Date(Date.now() + 60 * 60_000);
  const local = new Date(expiration.getTime() - expiration.getTimezoneOffset() * 60_000);
  await panel.getByLabel("Credential expiration (local time)").fill(local.toISOString().slice(0, 16));
  await action("Create GitHub setup").click();
  await action("Reload current status").click();
  await expect(panel.getByRole("status").filter({ hasText: "Awaiting credential" })).toBeVisible();
  await expect(panel.locator('input[type="password"]')).toHaveCount(0);
  await action("Submit synthetic token").click();
  await action("Discover repositories").click();
  await panel.getByRole("group", { name: "Repository selection" }).getByRole("checkbox", { name: "fixture-org/runbooks" }).check();
  await action("Save repository selection").click();
  await action("Verify selected repositories").click();
  await action("Reload current status").click();
  await expect(panel.getByRole("status").filter({ hasText: "Verified, awaiting workspace enrollment" })).toBeVisible();
  await action("Enroll workspace").click();
  await action("Activate GitHub connector").click();
  await expect(panel.getByRole("status").filter({ hasText: "Active · 1 selected" })).toBeVisible();
  const id = (await panel.getByRole("heading", { name: /^GitHub setup / }).innerText()).slice("GitHub setup ".length);
  const base = "/api/v1/github-setups/" + id;
  const query = "?workspaceId=workspace-checkout";
  const active = apiContract.inspectGitHubSetup.responses[200].parse((await request(page, base + query)).body).data;
  const operation = { operation: "revoke", workspaceId: "workspace-checkout", setupRevision: active.setupRevision,
    accessRevision: active.accessRevision, credentialRevision: active.credentialRevision };
  expect((await request(page, base + "/operations" + query, { ...operation, setupRevision: active.setupRevision + 10 })).status).toBe(409);
  const governancePath = "/api/v1/workspaces/workspace-checkout/connectors/" + id + "/governance";
  const governance = apiContract.inspectConnectorGovernance.responses[200].parse((await request(page, governancePath)).body).data;
  expect((await request(page, governancePath + "/revoke", { expectedRevision: governance.revision })).status).toBe(200);
  await action("Reload current status").click();
  await expect(panel.getByRole("status").filter({ hasText: "Credential revoked · 1 selected" })).toBeVisible();
  await expect(panel.getByText("Workspace scope revoked", { exact: true })).toBeVisible();
  expect((await request(page, base + "/operations" + query, { operation: "activate", workspaceId: "workspace-checkout",
    setupRevision: active.setupRevision, accessRevision: active.accessRevision })).status).toBe(409);
  page.once("dialog", dialog => { void dialog.accept(); });
  await action("Withdraw connector access").click();
  await expect(panel.getByRole("status").filter({ hasText: "Disabled · 1 selected" })).toBeVisible();
  const replay = await request(page, base + "/operations" + query, operation);
  expect(replay.status).toBe(200);
  expect(apiContract.operateGitHubSetup.responses[200].parse(replay.body).data).toMatchObject({ setup: { credentialStatus: "revoked" } });
  await action("Schedule credential cleanup").click();
  await panel.getByLabel("Replacement credential expiration (local time)").fill(local.toISOString().slice(0, 16));
  page.once("dialog", dialog => { void dialog.accept(); });
  await action("Replace credential").click();
  await expect(panel.getByText(/Replacement for github-setup/)).toBeVisible();
  await action("Submit synthetic token").click();
  await action("Discover repositories").click();
  await panel.getByRole("group", { name: "Repository selection" }).getByRole("checkbox", { name: "fixture-org/runbooks" }).check();
  await action("Save repository selection").click();
  await action("Verify selected repositories").click();
  await action("Reload current status").click();
  await expect(panel.getByRole("status").filter({ hasText: "Verified, awaiting workspace enrollment" })).toBeVisible();
  await action("Enroll workspace").click();
  await action("Activate GitHub connector").click();
  await expect(panel.getByRole("status").filter({ hasText: "Active · 1 selected" })).toBeVisible();
});
