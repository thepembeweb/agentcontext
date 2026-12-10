import { expect, test, type Page } from "@playwright/test";
import { apiContract } from "@agentcontext/contracts";
import { request } from "./trigger-journeys";
import { navigate } from "./management-journeys";
import { waitForAppReady } from "./readiness";

async function login(page: Page, mode: string, user = "manager", workspaceId = "workspace") {
  await page.goto("/");
  await waitForAppReady(page, mode);
  await page.getByLabel("Email").fill(user + "@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-atlassian-browser-2026!");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator(".profile-menu summary")).toHaveText(user);
  const workspacePicker = page.getByRole("combobox", { name: "Workspace", exact: true });
  await workspacePicker.selectOption(workspaceId);
  await expect(workspacePicker).toHaveValue(workspaceId);
}

async function consent(page: Page, product: "Jira" | "Confluence", profile: string, account: string) {
  await navigate(page, "Atlassian");
  await page.getByLabel("Product and permission profile").selectOption(profile);
  await page.getByRole("button", { name: "Start " + product + " setup" }).click();
  await page.getByRole("button", { name: "Continue to Atlassian consent" }).click();
  await expect(page.getByRole("heading", { name: "Atlassian fixture consent" })).toBeVisible();
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await page.getByRole("button", { name: "Continue Atlassian authorization" }).click();
  await page.getByRole("button", { name: "Find eligible sites" }).click();
  await page.getByLabel("Eligible cloud site").selectOption("delivery-cloud");
  await page.getByRole("button", { name: "Check this site’s Atlassian account" }).click();
  await expect(page.getByRole("group", { name: "Account and site selection" }).getByText(account, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Confirm account and site" }).click();
  const discover = page.getByRole("button", { name: "Discover authorized resources" });
  await expect(discover).toBeVisible({ timeout: 20_000 });
  await discover.click();
}

async function activate(page: Page, profile: string) {
  const enrollment = page.locator("details").filter({ has: page.locator("summary").filter({ hasText: `${profile} ·` }) });
  await enrollment.getByRole("button", { name: "Save exact resource selection" }).click();
  await enrollment.getByRole("button", { name: "Verify selected resources" }).click();
  await openEnrollment(page, `${profile} · Verified and awaiting activation`);
  await enrollment.getByRole("button", { name: "Activate deterministic enrollment" }).click();
  await expect(enrollment.locator("summary").filter({ hasText: "Enrollment active" })).toBeVisible({ timeout: 20_000 });
}

function managementResponse(page: Page, operation: string) {
  return page.waitForResponse(response => response.url().endsWith("/atlassian") && response.request().method() === "POST" &&
    response.request().postDataJSON()?.operation === operation, { timeout: 30_000 });
}

async function openEnrollment(page: Page, status: string) {
  const summary = page.locator("summary").filter({ hasText: status });
  await expect(summary).toBeVisible({ timeout: 20_000 });
  if (await summary.locator("..").getAttribute("open") === null) await summary.click();
}

test("invalidates changed Jira scope, recovers retirement, and requires fresh consent", async ({ page }, info) => {
  test.setTimeout(240_000);
  await login(page, info.project.name);
  await consent(page, "Jira", "jira", "fixture-jira-owner");
  const checkout = page.getByRole("checkbox", { name: "Checkout delivery (CHECKOUT)" });
  const store = page.getByRole("checkbox", { name: "Store operations (STORE)" });
  await expect(page.getByRole("group", { name: "Jira project selection" }).getByRole("checkbox")).toHaveCount(2);
  await checkout.check();
  await page.getByRole("button", { name: "Save exact resource selection" }).click();
  const initial = managementResponse(page, "verify");
  await page.getByRole("button", { name: "Verify selected resources" }).click();
  const verified = apiContract.operateAtlassianSetup.responses[200].parse(await (await initial).json()).data;
  if (verified.kind !== "setup") throw Error("Expected a verified enrollment projection");
  const { id, setupRevision, accessRevision } = verified.setup;
  expect(verified.setup.progress).toBe("verified_inactive");
  const staleActivate = { id, setupRevision, accessRevision, operation: "activate", operationId: "r01-stale-activation" };
  const path = "/api/v1/workspaces/workspace/atlassian";

  await openEnrollment(page, "Verified and awaiting activation");
  await page.getByRole("button", { name: "Discover authorized resources" }).click();
  await checkout.uncheck();
  await store.check();
  await page.getByRole("button", { name: "Save exact resource selection" }).click();
  await expect(page.getByText("Projects 12345678901234567891", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Activate deterministic enrollment" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Verify selected resources" })).toBeEnabled();
  const stale = await request(page, path, staleActivate);
  expect([403, 409]).toContain(stale.status);
  const inactive = apiContract.listAtlassianSetups.responses[200].parse((await request(page, path)).body).data.setups.find(row => row.id === id);
  expect(inactive).toMatchObject({ progress: "resource_selection", verifiedAt: null,
    selection: { product: "jira", projectIds: ["12345678901234567891"] } });
  const refused = managementResponse(page, "verify");
  await page.getByRole("button", { name: "Verify selected resources" }).click();
  expect((await refused).status()).toBe(403);
  await expect(page.getByRole("alert")).toContainText("Atlassian could not verify the requested account, site or resource");
  await expect(page.getByRole("button", { name: "Activate deterministic enrollment" })).toHaveCount(0);

  await page.reload();
  await waitForAppReady(page, info.project.name);
  await navigate(page, "Atlassian");
  await openEnrollment(page, "Select and verify resources");
  await expect(page.getByText("Projects 12345678901234567891", { exact: true })).toBeVisible();
  const recovered = managementResponse(page, "recover");
  await page.getByRole("button", { name: "Check enrollment recovery" }).click();
  const recovery = apiContract.operateAtlassianSetup.responses[200].parse(await (await recovered).json()).data;
  expect(recovery).toMatchObject({ kind: "setup", setup: { progress: "resource_selection",
    verifiedAt: null, selection: { product: "jira", projectIds: ["12345678901234567891"] } } });
  await page.getByRole("button", { name: "Discover authorized resources" }).click();
  await store.uncheck();
  await checkout.check();
  await activate(page, "Jira project reads");
  await expect(page.getByText("Projects 12345678901234567890", { exact: true })).toBeVisible();
  const active = apiContract.listAtlassianSetups.responses[200].parse((await request(page, path)).body).data.setups.find(row => row.id === id)!;
  const retirement = managementResponse(page, "retire");
  await page.getByRole("button", { name: "Revoke enrollment" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Revoke and retire" }).click();
  expect((await retirement).status()).toBe(409);

  await page.reload();
  await waitForAppReady(page, info.project.name);
  await navigate(page, "Atlassian");
  await openEnrollment(page, "Fresh consent required or enrollment revoked");
  await expect(page.getByText("Cleanup required", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Start fresh consent" })).toHaveCount(0);
  const oldScope = await request(page, path, { operation: "discover-resources", id,
    setupRevision: active.setupRevision, accessRevision: active.accessRevision });
  expect([403, 409]).toContain(oldScope.status);
  for (let visit = 0; visit < 4; visit++) {
    const recovering = managementResponse(page, "recover-retirement");
    await page.getByRole("button", { name: "Recover retirement" }).click();
    const result = apiContract.operateAtlassianSetup.responses[200].parse(await (await recovering).json()).data;
    if (result.kind !== "setup") throw Error("Expected retirement status");
    if (result.setup.retirement === "scheduled") break;
    expect(result.setup.retirement).toBe("due");
  }
  await expect(page.getByText("Cleanup scheduled", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Discover authorized resources" })).toHaveCount(0);
  await page.getByRole("button", { name: "Start fresh consent" }).click();
  await expect(page.getByRole("heading", { name: "Atlassian fixture consent" })).toBeVisible();
});

test("recovers an uncertain Confluence exchange only after explicit fresh consent", async ({ page }, info) => {
  await login(page, info.project.name);
  await navigate(page, "Atlassian");
  const observations = async () => (await (await page.request.get("/__atlassian-browser/observations")).json()).pageProfileExchanges;
  const before = await observations();
  await page.getByLabel("Product and permission profile").selectOption("confluence-pages");
  await page.getByRole("button", { name: "Start Confluence setup" }).click();
  await page.getByRole("button", { name: "Continue to Atlassian consent" }).click();
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await page.getByRole("button", { name: "Continue Atlassian authorization" }).click();
  await openEnrollment(page, "Authorization exchange outcome unknown");
  await expect(page.getByRole("button", { name: "Find eligible sites" })).toHaveCount(0);
  expect(await observations()).toBe(before + 1);

  await page.reload();
  await waitForAppReady(page, info.project.name);
  await navigate(page, "Atlassian");
  await openEnrollment(page, "Authorization exchange outcome unknown");
  await page.getByRole("button", { name: "Refresh Atlassian status" }).click();
  await openEnrollment(page, "Authorization exchange outcome unknown");
  expect(await observations()).toBe(before + 1);

  await page.getByRole("button", { name: "Start fresh consent" }).click();
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await page.getByRole("button", { name: "Continue Atlassian authorization" }).click();
  await openEnrollment(page, "Choose an account and site");
  expect(await observations()).toBe(before + 2);
});

const knowledgeWorkspace = "workspace-delivery";
const delivery = `/api/v1/workspaces/${knowledgeWorkspace}`;

async function call(page: Page, path: string, status: number, body?: unknown) {
  const result = await request(page, delivery + path, body);
  expect(result.status, JSON.stringify(result.body)).toBe(status);
  return result.body;
}

test("creates an Independent Jira Task through exact approval and recovers an ambiguous outcome", async ({ page, browser, baseURL }, info) => {
  test.setTimeout(240_000);
  await login(page, info.project.name);
  await consent(page, "Jira", "jira-task-create-v1", "fixture-jira-task-owner");
  await page.getByRole("radio", { name: "Checkout delivery (CHECKOUT)" }).check();
  await activate(page, "Jira project reads and governed Task creation");
  const context = await browser.newContext({ ...(baseURL && { baseURL }), ignoreHTTPSErrors: true });
  try {
    const reviewer = await context.newPage();
    for (const [summary, status, outcome] of [
      ["Prepare checkout follow-up", "confirmed", "Confirmed"],
      ["Exercise unknown outcome", "operator-review-required", "Operator review required"]
    ] as const) {
      await page.getByLabel("Task summary").fill(summary);
      await page.getByLabel("Task description").fill("Confirm the checkout recovery checklist.");
      const prepared = page.waitForResponse(response => response.url().endsWith("/atlassian") &&
        response.request().method() === "POST" && response.request().postDataJSON()?.operation === "prepare-jira-task");
      await page.getByRole("button", { name: "Prepare Jira Task" }).click();
      const response = await prepared;
      expect(response.status(), JSON.stringify(await response.json())).toBe(200);
      await expect(page.getByText("Verified issue type Task (10001)", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Dispatch approved Jira Task" })).toHaveCount(0);
      const operation = await page.getByLabel("Task operation reference").inputValue();
      await page.getByRole("button", { name: "Request exact Task approval" }).click();
      await expect(page.getByRole("status").filter({ hasText: "Approval pending" })).toBeVisible({ timeout: 25_000 });
      await expect(page.getByRole("button", { name: "Approve Jira Task" })).toHaveCount(0);
      await navigate(page, "Overview");
      if (summary === "Prepare checkout follow-up") await login(reviewer, info.project.name, "replacement");
      await navigate(reviewer, "Atlassian");
      await reviewer.getByLabel("Task operation reference").fill(operation);
      await reviewer.getByRole("button", { name: "Load Task status and review" }).click();
      await expect(reviewer.getByText(summary, { exact: true })).toBeVisible();
      await reviewer.getByRole("button", { name: "Approve Jira Task" }).click();
      await reviewer.getByRole("dialog").getByRole("button", { name: "Confirm this exact decision" }).click();
      await expect(reviewer.getByRole("status").filter({ hasText: "Approval approved" })).toBeVisible({ timeout: 25_000 });
      await navigate(reviewer, "Overview");
      await navigate(page, "Atlassian");
      await page.getByLabel("Task operation reference").fill(operation);
      await page.getByRole("button", { name: "Load Task status and review" }).click();
      const dispatch = page.waitForResponse(reply => reply.url().endsWith("/atlassian") && reply.request().method() === "POST" &&
        reply.request().postDataJSON()?.operation === "dispatch-jira-task", { timeout: 45_000 });
      await page.getByRole("button", { name: "Dispatch approved Jira Task" }).click();
      const settlement = await dispatch;
      const body: unknown = await settlement.json();
      expect(settlement.status(), JSON.stringify(body)).toBe(200);
      const operationResult = apiContract.operateAtlassianSetup.responses[200].parse(body).data;
      expect(operationResult).toMatchObject({ kind: "jira-task", result: { executionId: operation, outcome: { status } } });
      await page.getByLabel("Task operation reference").fill(operation);
      const recover = page.waitForResponse(reply => reply.url().endsWith("/atlassian") && reply.request().method() === "POST" &&
        reply.request().postDataJSON()?.operation === "inspect-jira-task", { timeout: 35_000 });
      await page.getByRole("button", { name: "Load Task status and review" }).click();
      const recovered = await recover;
      const details: unknown = await recovered.json();
      expect(recovered.status(), JSON.stringify(details)).toBe(200);
      expect(apiContract.operateAtlassianSetup.responses[200].parse(details).data)
        .toMatchObject({ kind: "jira-task", result: { executionId: operation, outcome: { status }, mayDispatch: false } });
      await expect(page.getByRole("status").filter({ hasText: outcome })).toBeVisible({ timeout: 35_000 });
      await expect(page.getByRole("button", { name: "Dispatch approved Jira Task" })).toHaveCount(0);
      if (outcome === "Confirmed") await expect(page.getByText("CHECKOUT-1", { exact: true })).toBeVisible();
    }
    await page.locator("main").screenshot({ path: info.outputPath("atlassian-jira-unknown-outcome.png") });
  } finally { await context.close(); }
});

test("continues a protected Confluence tree through acquisition, independent publication and citation", async ({ page, browser, baseURL }, info) => {
  test.setTimeout(240_000);
  await login(page, info.project.name);
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-delivery");
  await consent(page, "Confluence", "confluence-trees-v1", "fixture-confluence-owner");
  await page.getByLabel("Containing space").selectOption("space-delivery");
  await page.getByLabel("Tree root page ID").fill("page-checkout");
  await page.getByRole("button", { name: "Check exact page visibility" }).click();
  await expect(page.getByText("Page page-checkout in space space-delivery is visible at version 4.")).toBeVisible();
  await activate(page, "Confluence page trees");
  await page.getByRole("button", { name: "Manage sources for this enrollment" }).click();
  await page.getByLabel("Source name").fill("Checkout runbook tree");
  await page.getByLabel("Verified Confluence resource").selectOption("tree:page-checkout");
  const created = page.waitForResponse(response => response.url().endsWith("/sources") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Create source", exact: true }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  const source = apiContract.createSource.responses[201].parse(await response.json()).data;
  await navigate(page, "Overview");
  const sourcePath = "/sources/" + source.id;
  const synchronize = async () => apiContract.syncSource.responses[200].parse(await call(page, sourcePath + "/sync", 200, {})).data;
  const firstBatch = await synchronize();
  expect(firstBatch.source.syncStatus).toBe("syncing");
  expect(firstBatch.snapshots).toHaveLength(8);
  await page.reload();
  await waitForAppReady(page, info.project.name);
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-delivery");
  // Keep the session on the fixture origin without concurrent workspace polling during HTTP setup.
  const idle = "/__atlassian-browser/ready";
  await page.goto(idle);
  const resumed = apiContract.getSource.responses[200].parse(await call(page, sourcePath, 200)).data;
  expect(resumed.syncStatus).toBe("syncing");
  const lastBatch = await synchronize();
  expect(lastBatch.source.syncStatus).toBe("succeeded");
  expect(lastBatch.source.currentSnapshotIds).toHaveLength(10);
  const snapshots = apiContract.listSourceSnapshots.responses[200].parse(await call(page, sourcePath + "/snapshots", 200)).data;
  expect(snapshots).toHaveLength(10);
  expect(snapshots).toContainEqual(expect.objectContaining({ sourceLocator: "confluence:delivery-cloud:page:page-checkout", externalRevision: "4" }));
  if (!lastBatch.job) throw new Error("No queued Confluence ingestion");
  const run = "/ingestion/jobs/" + lastBatch.job.id + "/run";
  const job = apiContract.runIngestionJob.responses[200].parse(await call(page, run, 200, {})).data;
  expect(job.status).toBe("completed");
  const refinement = "/refinement/sessions";
  let session = apiContract.createRefinementSession.responses[201].parse(await call(page, refinement, 201, {
    ingestionJobId: job.id, title: "Checkout operations", objective: "Review and retain the checkout recovery checklist"
  })).data;
  expect(session.evidence).toEqual(expect.arrayContaining([expect.objectContaining({ type: "source", sourceRevision: "4" })]));
  const sessionPath = refinement + "/" + session.session.id;
  for (const prompt of session.session.questions) {
    session = apiContract.answerRefinementQuestion.responses[200].parse(await call(page, sessionPath + "/answers", 200, {
      expectedVersion: session.version, questionId: prompt.id, text: "Confirm the checkout recovery checklist and its owner."
    })).data;
  }
  session = apiContract.generateRefinementDraft.responses[200].parse(await call(page, sessionPath + "/generate-draft", 200, {
    expectedVersion: session.version
  })).data;
  session = apiContract.reviewRefinementDraft.responses[200].parse(await call(page, sessionPath + "/complete", 200, {
    expectedVersion: session.version
  })).data;
  const collection = apiContract.createCollection.responses[201].parse(await call(page, "/collections", 201, {
    name: "Checkout operations evidence", description: "", tags: [], reviewIntervalDays: null
  })).data;
  const document = apiContract.convertRefinementSession.responses[201].parse(await call(page, sessionPath + "/convert", 201, {
    expectedVersion: session.version, collectionId: collection.id, title: "Checkout operations and recovery",
    slug: "checkout-operations-and-recovery", description: "", tags: [], changeSummary: "Retain content from the reviewed tree"
  })).data;
  const review = apiContract.submitPublicationReview.responses[201].parse(await call(page, "/documents/" + document.id + "/review", 201, {
    expectedRevisionId: document.currentDraftRevisionId
  })).data;
  const reviewPath = "/publication-reviews/" + review.id;
  const assigned = apiContract.authorizePublicationReviewer.responses[200].parse(await call(page, reviewPath + "/authorize", 200, {
    expectedVersion: review.version, reviewerId: "replacement", expiresAt: "2026-01-01T00:05:00.000Z"
  })).data;
  expect(assigned).toMatchObject({ revisionId: review.revisionId, version: review.version + 1 });
  await page.goto("about:blank");

  const context = await browser.newContext({ ...(baseURL && { baseURL }), ignoreHTTPSErrors: true });
  try {
    const reviewer = await context.newPage();
    await login(reviewer, info.project.name, "replacement", knowledgeWorkspace);
    const reviewResponses: string[] = [];
    reviewer.on("response", response => {
      const { pathname } = new URL(response.url());
      if (pathname.startsWith("/api/")) reviewResponses.push(`${response.request().method()} ${pathname} ${response.status()}`);
    });
    const approved = await test.step("approves the exact assigned revision in Collections", async () => {
      try {
        const queue = apiContract.listPublicationReviews.responses[200].parse(
          await call(reviewer, "/publication-reviews", 200)).data;
        expect(queue).toContainEqual(expect.objectContaining({
          id: review.id, revisionId: review.revisionId, version: assigned.version,
          protectedReview: expect.objectContaining({ reviewerId: "replacement", canReview: true })
        }));
        await navigate(reviewer, "Collections");
        await expect(reviewer.getByText("Document inventory is unavailable with your current access.")).toBeVisible({ timeout: 20_000 });
        const assignedReview = reviewer.getByRole("region", { name: "Assigned publication review" })
          .filter({ hasText: `Revision ${review.revisionId}` });
        await assignedReview.getByRole("button", { name: "Open assigned revision" }).click();
        await expect(assignedReview.getByLabel("Markdown preview")).toContainText("checkout recovery checklist");
        const [response] = await Promise.all([
          reviewer.waitForResponse(response => response.request().method() === "POST" &&
            new URL(response.url()).pathname === `${delivery}${reviewPath}/approve`, { timeout: 20_000 }),
          assignedReview.getByRole("button", { name: "Approve revision" }).click()
        ]);
        expect(response.request().postDataJSON()).toEqual({ expectedVersion: assigned.version });
        expect(response.status()).toBe(200);
        const decision = apiContract.approvePublicationReview.responses[200].parse(await response.json()).data;
        expect(decision).toMatchObject({
          revisionId: review.revisionId, status: "approved", approvals: [{ reviewerId: "replacement" }]
        });
        return decision;
      } catch (error) {
        await info.attach("reviewer-collections", {
          body: (await reviewer.locator("main").ariaSnapshot({ timeout: 1000 }).catch(() => "")) + "\n" + reviewResponses.join("\n"),
          contentType: "text/plain"
        });
        throw error;
      }
    });
    await reviewer.goto(idle);
    await call(reviewer, reviewPath + "/publish", 404, { expectedVersion: approved.version });
    await reviewer.goto("about:blank");
    await page.goto(idle);
    const published = apiContract.publishReview.responses[200].parse(await call(page, reviewPath + "/publish", 200, {
      expectedVersion: approved.version
    })).data;
    expect(published).toMatchObject({ revisionId: review.revisionId, status: "published" });
    const publications = apiContract.listDocumentPublications.responses[200].parse(
      await call(page, "/documents/" + document.id + "/publications", 200)).data;
    expect(publications).toContainEqual(expect.objectContaining({ revisionId: review.revisionId, indexingStatus: "indexed" }));
    const search = apiContract.searchKnowledge.responses[200].parse(await call(page, "/search", 200, {
      query: "checkout recovery checklist", strategy: "lexical", topK: 10
    })).data;
    const hit = search.find(result => result.documentId === document.id);
    if (!hit) throw new Error("The published Confluence revision is missing from authorized retrieval");
    const citationPath = "/documents/" + document.id + "/revisions/" + hit.revisionId + "/chunks/" + hit.chunkId + "/citation";
    const citation = apiContract.getCitation.responses[200].parse(await call(page, citationPath, 200)).data;
    expect(citation).toEqual(hit.citation);
    expect(citation).toMatchObject({ revisionId: review.revisionId });
    expect(citation.provenance.some(entry => entry.type === "source" && job.snapshotIds.includes(entry.referenceId))).toBe(true);
    await page.goto("about:blank");
    await reviewer.goto(idle);
    await call(reviewer, citationPath, 404);
  } finally { await context.close(); }
});
