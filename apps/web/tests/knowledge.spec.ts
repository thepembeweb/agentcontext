import { expect, test } from "@playwright/test";
import { RetrievalResponse } from "@agentcontext/contracts";
import { waitForAppReady } from "./readiness";

test("shows knowledge freshness and the authorized seeded graph", async ({ page }, testInfo) => {
  await page.goto("/");
  await waitForAppReady(page, testInfo.project.name);
  await page.getByLabel("Email").fill("maya@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
  await page.getByRole("button", { name: "Knowledge", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Knowledge Workspace" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Source freshness" })).toBeVisible();
  await expect(page.getByText("Checkout Architecture", { exact: true })).toBeVisible();
  await expect(page.getByText("Not published", { exact: true })).toBeVisible();
  await expect(page.getByText("Published never · indexing not applicable").first()).toBeVisible();
  for (const journey of [
    "Managed enterprise:", "Independent developer:", "Organisation publication restriction:",
    "Connector revocation:", "Indexing failure and retry:"
  ]) {
    await expect(page.getByText(journey, { exact: false })).toBeVisible();
  }

  await page.getByRole("button", { name: "Graph Explorer", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Knowledge Graph Explorer" })).toBeVisible();
  await expect(page.getByRole("img", { name: /Authorized knowledge graph/ })).toBeVisible();
  await page.getByLabel("Inspect node").selectOption({ label: "document: Checkout Architecture" });
  await expect(page.getByRole("heading", { name: "Checkout Architecture" })).toBeVisible();
  await expect(page.getByText("Type: document · revision revision-checkout-1")).toBeVisible();
  await expect(page.locator("li").filter({ hasText: "tagged with" })).toContainText("checkout");
  await page.getByLabel("Filter graph").fill("no matching knowledge");
  await expect(page.getByText("No accessible graph nodes match this filter.")).toBeVisible();
});

test("submits, approves, publishes and archives a document revision", async ({ page }, testInfo) => {
  await page.goto("/");
  await waitForAppReady(page, testInfo.project.name);
  await page.getByLabel("Email").fill("maya@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
  await page.getByRole("button", { name: "Collections", exact: true }).click();
  await page.getByLabel("Collection name").fill("Publication browser collection");
  await page.getByRole("button", { name: "Create collection" }).click();
  await expect(page.getByRole("heading", { name: "Documents in Publication browser collection" })).toBeVisible();
  await page.getByLabel("Document title").fill("Publication browser document");
  await page.getByLabel("Document slug").fill("publication-browser-document");
  await page.getByRole("button", { name: "Create document" }).click();
  await page.getByRole("button", { name: "Submit current revision for review" }).click();
  await expect(page.getByRole("button", { name: "Approve revision" })).toBeEnabled();
  await page.getByRole("button", { name: "Approve revision" }).click();
  await expect(page.getByRole("button", { name: "Publish revision" })).toBeEnabled();
  await page.getByRole("button", { name: "Publish revision" }).click();
  await expect(page.getByRole("button", { name: "Archive publication" })).toBeEnabled();
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByLabel("Query").fill("publication");
  await page.getByLabel("Collections").selectOption({ label: "Publication browser collection" });
  const searchResponsePromise = page.waitForResponse((response) =>
    response.url().includes("/api/v1/workspaces/workspace-checkout/search") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Search", exact: true }).last().click();
  const searchResponse = await searchResponsePromise;
  const searchData = RetrievalResponse.parse(await searchResponse.json());
  const targetDocumentId = searchData.data[0]?.documentId;
  if (!targetDocumentId) throw new Error("Published browser document was not returned by search");
  await expect(page.getByText(/Revision .* · chunk chunk-/)).toBeVisible();
  await expect(page.getByRole("status")).toContainText("Evidence available");
  await page.getByRole("button", { name: "Resolve exact citation" }).click();
  await expect(page.getByText(/Citation revalidated for revision/)).toBeVisible();
  await page.getByRole("link", { name: "Open cited source revision" }).click();
  await expect(page.getByLabel("Compare with revision")).toHaveValue(searchData.data[0]!.revisionId);
  await expect(page.getByRole("heading", { name: /^Selected revision/u })).toBeFocused();
  await page.getByRole("button", { name: "Knowledge Evaluations", exact: true }).click();
  await page.getByLabel("Dataset name").fill("Browser evaluation");
  await page.getByLabel("Query", { exact: true }).fill("publication");
  await page.getByLabel("Relevant document ID (optional)").fill(targetDocumentId);
  await page.getByRole("button", { name: "Add case" }).click();
  await page.getByRole("button", { name: "Create dataset" }).click();
  await page.getByRole("button", { name: "Create next version" }).click();
  await page.getByRole("button", { name: "Remove case" }).click();
  await page.getByLabel("Query", { exact: true }).fill("publication revision");
  await page.getByLabel("Relevant document ID (optional)").fill(targetDocumentId);
  await page.getByRole("button", { name: "Add case" }).click();
  await page.getByRole("button", { name: "Save as new version" }).click();
  await page.getByRole("combobox", { name: "Dataset", exact: true }).selectOption({ label: "Browser evaluation (latest v2)" });
  await page.getByRole("combobox", { name: "Inspect/run version", exact: true }).selectOption("1");
  await expect(page.getByText("publication · user-maya · available")).toBeVisible();
  await page.getByRole("combobox", { name: "Inspect/run version", exact: true }).selectOption("2");
  await page.getByRole("combobox", { name: "Strategy", exact: true }).selectOption("hybrid");
  await page.getByRole("button", { name: "Run evaluation" }).click();
  await page.getByRole("button", { name: "Compare all strategies" }).click();
  await expect(page.getByRole("heading", { name: "Strategy comparison · selected dataset version and top K" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "lexical", exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: "vector", exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: "hybrid", exact: true }).first()).toBeVisible();
  await expect(page.locator("tbody tr").first().locator("td").last()).toHaveText("0.18");
  await expect(page.getByText(/Precision@k .+ Recall@k /).first()).toBeVisible();
  await page.getByRole("button", { name: "Collections", exact: true }).click();
});

test("clears the exact assigned publication projection after review withdrawal", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "simulated", "This browser fixture exercises HTTP response handling");
  const base = "**/workspaces/workspace-checkout/publication-reviews";
  const review = {
    id: "protected-review", workspaceId: "workspace-checkout", documentId: "protected-document", revisionId: "immutable-revision",
    authorId: "fixture-author", submittedBy: "fixture-author", submittedAt: "2026-01-01T00:00:00.000Z",
    status: "awaiting-review", changeRequest: null, approvals: [], version: 2
  };
  const expiresAt = "2099-01-01T00:00:00.000Z";
  let withdrawn = false;
  await page.route(base, route => route.fulfill({ json: { data: withdrawn ? [] : [{ ...review, protectedReview: {
    reviewerId: "fixture-reviewer", expiresAt, status: "active", canManage: false, canReview: true
  } }] } }));
  await page.route(base + "/protected-review/projection", route => !withdrawn
    ? route.fulfill({ json: { data: { review, expiresAt, markdown: "Exact protected review fixture" } } })
    : route.fulfill({ status: 404, json: { code: "NOT_FOUND", message: "Review not found", requestId: "review-withdrawn" } }));
  await page.goto("/");
  await waitForAppReady(page, testInfo.project.name);
  await page.getByLabel("Email").fill("maya@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
  await page.getByRole("button", { name: "Collections", exact: true }).click();
  const assigned = page.getByRole("heading", { name: "Assigned publication review" });
  await expect(assigned).toBeVisible();
  await page.getByRole("button", { name: "Open assigned revision" }).click();
  const protectedText = page.getByText("Exact protected review fixture", { exact: true });
  await expect(protectedText).toBeVisible();
  await expect(page.getByRole("button", { name: "Approve revision" })).toBeEnabled();
  withdrawn = true;
  await expect(protectedText).toHaveCount(0);
  await expect(assigned).toHaveCount(0);
});

test("manages simulated connectors and source access", async ({ page }, testInfo) => {
  await page.goto("/");
  await waitForAppReady(page, testInfo.project.name);
  await page.getByLabel("Email").fill("maya@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("summary")).toHaveText("Maya");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  await page.getByLabel("Connector name", { exact: true }).fill("Browser connector");
  await page.getByRole("button", { name: "Create connector" }).click();
  await expect(page.getByRole("heading", { name: "Browser connector (confluence, active)" })).toBeVisible();
  await page.getByRole("button", { name: "Test simulated connection" }).click();
  await expect(page.getByRole("status")).toContainText("no external service was contacted");
  await page.getByLabel("Edit connector name").fill("Updated connector");
  await page.getByRole("button", { name: "Update connector" }).click();
  await expect(page.getByRole("heading", { name: "Updated connector (confluence, active)" })).toBeVisible();
  await page.getByLabel("Source type").selectOption("confluence");
  await page.getByLabel("Source name").fill("Browser source");
  await page.getByRole("combobox", { name: "Connector", exact: true }).selectOption({ label: "Updated connector" });
  await page.getByLabel("Page URL").fill("https://example.test/docs");
  await page.getByRole("button", { name: "Preview selection" }).click();
  await expect(page.getByRole("heading", { name: "Selection preview" })).toBeVisible();
  await expect(page.getByText("Checkout publishes order events to SQS.", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Create source" }).click();
  await expect(page.getByRole("heading", { name: "Edit source: Browser source" })).toBeVisible();
  await page.getByRole("button", { name: "Synchronize saved source" }).click();
  await expect(page.getByText("Snapshots created; ingestion job queued.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Accessible snapshot history" })).toBeVisible();
  await page.getByRole("button", { name: "Run ingestion" }).click();
  await expect(page.getByText("completed · completed · 100%")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Candidate claims (unverified)" })).toBeVisible();
  await page.getByRole("button", { name: "Synchronize saved source" }).click();
  await expect(page.getByText("Source unchanged; no new snapshot or job.")).toBeVisible();
  await page.getByRole("button", { name: "Knowledge", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Source freshness" })).toBeVisible();
  await expect(page.getByText("Browser source", { exact: false })).toBeVisible();
  await expect(page.getByText(/Last successful sync/)).toBeVisible();
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  await page.getByRole("button", { name: /Browser source \(confluence/ }).click();
  await page.getByLabel("Source name").fill("Updated source");
  await page.getByRole("button", { name: "Update source" }).click();
  await expect(page.getByRole("heading", { name: "Edit source: Updated source" })).toBeVisible();
  await page.getByRole("button", { name: "Resource access", exact: true }).click();
  await page.getByLabel("Resource type").selectOption("knowledge-source");
  await page.getByRole("combobox", { name: "Subject", exact: true }).selectOption("user-maya");
  await page.getByRole("button", { name: "Add grant" }).click();
  await expect(page.getByRole("row").filter({ hasText: "knowledge-source:" })).toContainText("user-maya");
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  await expect(page.getByText("Updated source", { exact: false })).toHaveCount(0);
  await page.getByRole("button", { name: "Disable connector" }).click();
  await expect(page.getByRole("heading", { name: "Updated connector (confluence, disabled)" })).toBeVisible();
  await page.getByRole("button", { name: "Test simulated connection" }).click();
  await expect(page.getByRole("status")).toContainText("Connector is disabled");
});

test("reports and recovers a partial simulated Git import", async ({ page }, testInfo) => {
  await page.goto("/");
  await waitForAppReady(page, testInfo.project.name);
  await page.getByLabel("Email").fill("maya@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  await page.getByLabel("Connector name", { exact: true }).fill("Browser Git fixture");
  await page.getByLabel("Provider").selectOption("github");
  await page.getByRole("button", { name: "Create connector" }).click();
  await expect(page.getByRole("heading", { name: "Browser Git fixture (github, active)" })).toBeVisible();
  await page.getByLabel("Source type").selectOption("git");
  await page.getByLabel("Source name").fill("Partial Git source");
  await page.getByRole("combobox", { name: "Connector", exact: true }).selectOption({ label: "Browser Git fixture" });
  await page.getByRole("textbox", { name: "Repository", exact: true }).fill("demo/checkout");
  await page.getByLabel("File paths, comma-separated").fill("README.md, missing.md");
  await page.getByRole("button", { name: "Preview selection" }).click();
  await expect(page.getByRole("alert").first()).toContainText("Synthetic file unavailable: missing.md");
  await page.getByRole("button", { name: "Create source" }).click();
  await page.getByRole("button", { name: "Synchronize saved source" }).click();
  await expect(page.locator("article").filter({ has: page.getByRole("alert") }).getByRole("alert"))
    .toContainText("Synthetic file unavailable: missing.md");
  await page.getByLabel("File paths, comma-separated").fill("README.md");
  await page.getByLabel("Source name").fill("Recovered Git source");
  await page.getByRole("button", { name: "Update source" }).click();
  await expect(page.getByRole("heading", { name: "Edit source: Recovered Git source" })).toBeVisible();
  await page.getByRole("button", { name: "Synchronize saved source" }).click();
  await expect(page.getByText("Source recovered; ingestion job queued.")).toBeVisible();
});

test("refines ingested source material into an unpublished review draft", async ({ page }, testInfo) => {
  await page.goto("/");
  await waitForAppReady(page, testInfo.project.name);
  await page.getByLabel("Email").fill("maya@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
  const jobId = await page.evaluate(async () => {
    const csrf = document.cookie.split("; ").find((cookie) => cookie.startsWith("agentcontext_csrf="))?.split("=")[1];
    const send = async (path: string, body: unknown) => {
      const response = await fetch(`/api/v1/workspaces/workspace-checkout${path}`, {
        method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-csrf-token": csrf ?? "" },
        body: JSON.stringify(body)
      });
      if (!response.ok) throw new Error(`Request failed: ${response.status}`);
      return response.json();
    };
    const connector = await send("/connectors", { provider: "confluence", name: "Refinery browser connector", configuration: { accountLabel: "" } }) as { data: { id: string } };
    const source = await send("/sources", { type: "confluence", name: "Refinery browser source", connectorId: connector.data.id,
      configuration: { pageUrl: "https://example.test/architecture", space: null, pageId: null, includeChildren: false } }) as { data: { id: string } };
    const sync = await send(`/sources/${source.data.id}/sync`, {}) as { data: { job: { id: string } } };
    await send(`/ingestion/jobs/${sync.data.job.id}/run`, {});
    return sync.data.job.id;
  });
  await page.getByRole("button", { name: "Knowledge Refinery", exact: true }).click();
  await page.getByLabel("Ingestion job").selectOption(jobId);
  await page.getByLabel("Session title").fill("Browser refinement");
  await page.getByRole("button", { name: "Create refinement session" }).click();
  await expect(page.getByText("Why must order intake and downstream processing be asynchronous?")).toBeVisible();
  await page.getByLabel("Answer").fill("To decouple intake and allow independent scaling.");
  await page.getByRole("button", { name: "Save answer" }).click();
  await expect(page.getByText("What happens when downstream processing fails or the same event is delivered twice?")).toBeVisible();
  const claimReview = page.locator("details").filter({ has: page.getByText(/^Review claim /) }).first();
  await claimReview.locator("summary").click();
  await claimReview.getByLabel("Assessment status").selectOption("supported");
  await claimReview.getByLabel("Assessment rationale").fill("Reviewed against the synthetic source.");
  await claimReview.getByRole("checkbox").first().check();
  await claimReview.getByRole("button", { name: "Save assessment" }).click();
  await expect(page.getByText(/source, supported;/)).toBeVisible();
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await page.getByRole("button", { name: "Knowledge Refinery", exact: true }).click();
  await page.getByRole("button", { name: "Browser refinement (awaiting-answer)", exact: true }).click();
  await expect(page.getByText("What happens when downstream processing fails or the same event is delivered twice?")).toBeVisible();
  await page.getByLabel("Answer").fill("The team investigates duplicates and failures.");
  await page.getByRole("button", { name: "Save answer" }).click();
  await page.getByRole("button", { name: "Generate draft" }).click();
  await expect(page.getByLabel("Draft Markdown")).toContainText("Evidence:");
  await page.getByLabel("Draft Markdown").fill("# Edited by a reviewer");
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("button", { name: "Submit for review" })).toBeEnabled();
  await page.getByRole("button", { name: "Submit for review" }).click();
  await expect(page.getByText(/Objective:.*in-review/)).toBeVisible();
});

test("manages quick notes, promotes a draft and clears revoked content", async ({ page }, testInfo) => {
  await page.goto("/");
  await waitForAppReady(page, testInfo.project.name);
  await page.getByLabel("Email").fill("maya@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("summary")).toHaveText("Maya");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
  await page.getByRole("button", { name: "Quick Notes", exact: true }).click();
  await page.getByLabel("Note title").fill("Browser quick note");
  await page.getByLabel("Note content").fill("First observation");
  await page.getByLabel("Note tags, comma-separated").fill("browser, retry");
  await page.getByRole("button", { name: "Create note" }).click();
  await expect(page.getByRole("heading", { name: "Note: Browser quick note" })).toBeVisible();
  await page.getByLabel("Edit content").fill("Updated observation");
  await expect(page.getByRole("button", { name: "Save note" })).toBeEnabled();
  await page.getByRole("button", { name: "Save note" }).click();
  await expect(page.getByText("Status: active · Version 2")).toBeVisible();
  await page.getByLabel("Search notes").fill("Updated observation");
  await page.getByLabel("Filter by tag").fill("retry");
  await expect(page.getByRole("button", { name: "Browser quick note (active)" })).toBeVisible();
  await page.getByLabel("Select Browser quick note for refinement").check();
  await expect(page.getByText("1 selected for refinement.", { exact: false })).toBeVisible();
  await page.getByLabel("Target collection").selectOption("collection-checkout");
  await page.getByLabel("Document slug").fill("browser-quick-note");
  await expect(page.getByRole("button", { name: "Promote to draft" })).toBeEnabled();
  await page.getByRole("button", { name: "Promote to draft" }).click();
  await expect(page.getByRole("status")).toContainText("Created draft: Browser quick note");
  await expect(page.getByRole("button", { name: "Archive note" })).toBeEnabled();
  await page.getByRole("button", { name: "Archive note" }).click();
  await expect(page.getByText("Status: archived · Version 3")).toBeVisible();
  const status = await page.evaluate(async () => {
    const response = await fetch("/api/v1/workspaces/workspace-checkout/notes", { credentials: "same-origin" });
    const notes = await response.json() as { data: { id: string; title: string }[] };
    const note = notes.data.find((item) => item.title === "Browser quick note");
    if (!note) throw new Error("Missing browser note");
    const csrf = document.cookie.split("; ").find((cookie) => cookie.startsWith("agentcontext_csrf="))?.split("=")[1];
    return (await fetch("/api/v1/workspaces/workspace-checkout/resource-grants", {
      method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-csrf-token": csrf ?? "" },
      body: JSON.stringify({ resourceType: "quick-note", resourceId: note.id, subjectType: "user", subjectId: "user-maya",
        actions: ["knowledge:read"], effect: "deny", expiresAt: null })
    })).status;
  });
  expect(status).toBe(201);
  await expect(page.getByLabel("Edit content")).toHaveCount(0, { timeout: 10000 });
  await expect(page.getByRole("button", { name: "Browser quick note (archived)" })).toHaveCount(0);
});

test("creates, imports, revises and restores Markdown drafts safely", async ({ page }, testInfo) => {
  await page.goto("/");
  await waitForAppReady(page, testInfo.project.name);
  await page.getByLabel("Email").fill("maya@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("summary")).toHaveText("Maya");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
  await page.getByRole("button", { name: "Collections", exact: true }).click();
  await page.getByLabel("Collection name").fill("Checkout Architecture");
  await page.getByRole("button", { name: "Create collection" }).click();
  await expect(page.getByRole("alert")).toContainText("Resource changed or is archived");
  await page.getByLabel("Collection name").fill("Browser runbooks");
  await page.getByRole("button", { name: "Create collection" }).click();
  await expect(page.getByRole("heading", { name: "Documents in Browser runbooks" })).toBeVisible();
  await expect(page.getByText("knowledge-collection:create")).toBeVisible();
  await page.getByLabel("Document title").fill("Operations");
  await page.getByLabel("Document slug").fill("operations");
  await page.getByRole("button", { name: "Create document" }).click();
  await expect(page.getByRole("heading", { name: "Document: Operations" })).toBeVisible();
  const markdown = "# Safe preview\n\n**Bold** and [safe](https://example.test/path)\n\n" +
    "| Key | Value |\n| --- | --- |\n| One | Two |\n\n" +
    "<img src=x onerror=alert(1)>\n\n<script>alert(1)</script>\n\n" +
    "[bad](javascript:alert(1)) [encoded](javascript&#x3a;alert) [data](data:text/html,hi) [network](//example.test)\n\n" +
    "![remote](https://example.test/pixel)";
  await page.getByLabel("Markdown", { exact: true }).fill(markdown);
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("option", { name: /Revision 2/ })).toHaveCount(1);
  const preview = page.getByLabel("Markdown preview").first();
  await expect(preview.getByRole("heading", { name: "Safe preview" })).toBeVisible();
  await expect(preview.locator("strong")).toHaveText("Bold");
  await expect(preview.getByRole("table")).toContainText("Two");
  await expect(preview.getByRole("link", { name: "safe" })).toHaveAttribute("href", "https://example.test/path");
  await expect(preview.getByRole("link", { name: "bad" })).toHaveCount(0);
  for (const name of ["encoded", "data", "network"]) await expect(preview.getByRole("link", { name })).toHaveCount(0);
  await expect(preview.locator("img, script")).toHaveCount(0);
  const firstRevision = await page.getByRole("option", { name: /Revision 1/ }).getAttribute("value");
  if (!firstRevision) throw new Error("Missing first revision");
  await page.getByLabel("Compare with revision").selectOption(firstRevision);
  await expect(page.getByRole("heading", { name: "Current editor content" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Selected revision 1" })).toBeVisible();
  await page.getByRole("button", { name: "Restore as new draft" }).click();
  await expect(page.getByRole("option", { name: /Revision 3/ })).toHaveCount(1);
  await expect(page.getByLabel("Markdown", { exact: true })).toHaveValue("");
  await page.getByLabel("Import Markdown files").setInputFiles({
    name: "imported.md", mimeType: "text/markdown", buffer: Buffer.from("# Imported")
  });
  await expect(page.getByRole("button", { name: "imported (draft)" })).toBeVisible();
  await page.getByRole("button", { name: "Archive document" }).click();
  await expect(page.getByText("Status: archived")).toBeVisible();
});

test("manages collection and document grants from resource access", async ({ page }, testInfo) => {
  await page.goto("/");
  await waitForAppReady(page, testInfo.project.name);
  await page.getByLabel("Email").fill("maya@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("summary")).toHaveText("Maya");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
  await page.getByRole("button", { name: "Resource access", exact: true }).click();
  await page.getByRole("combobox", { name: "Subject", exact: true }).selectOption("user-jordan");
  await page.getByRole("combobox", { name: "Action", exact: true }).selectOption("knowledge:read");
  await page.getByRole("button", { name: "Add grant" }).click();
  await expect(page.getByRole("row").filter({ hasText: "knowledge-collection: Checkout Architecture" })).toContainText("user-jordan");
  await page.getByRole("combobox", { name: "Resource type" }).selectOption("knowledge-document");
  await page.getByRole("button", { name: "Evaluate access" }).click();
  await expect(page.getByRole("status")).toContainText("Denied: EXPLICIT_DENY");
  await page.getByRole("combobox", { name: "Action", exact: true }).selectOption("knowledge:update");
  await page.getByRole("combobox", { name: "Effect" }).selectOption("allow");
  await page.getByRole("button", { name: "Add grant" }).click();
  await expect(page.getByRole("row").filter({ hasText: "knowledge-document:" })).toContainText("knowledge:update");
  await page.getByRole("button", { name: "Evaluate access" }).click();
  await expect(page.getByRole("status")).toContainText("Allowed: EXPLICIT_ALLOW");
  const statuses = await page.evaluate(async () => {
    const csrf = document.cookie.split("; ").find((cookie) => cookie.startsWith("agentcontext_csrf="))?.split("=")[1];
    const headers = { "content-type": "application/json", "x-csrf-token": csrf ?? "" };
    const promote = await fetch("/api/v1/workspaces/workspace-checkout/members/membership-workspace-checkout-sam", {
      method: "PATCH", credentials: "same-origin", headers, body: JSON.stringify({ role: "owner" })
    });
    const remove = await fetch("/api/v1/workspaces/workspace-checkout/members/membership-workspace-checkout-maya", {
      method: "DELETE", credentials: "same-origin", headers
    });
    return [promote.status, remove.status];
  });
  expect(statuses).toEqual([204, 204]);
  await expect(page.getByRole("combobox", { name: "Workspace", exact: true })
    .locator("option[value='workspace-checkout']")).toHaveCount(0, { timeout: 10000 });
  await expect(page.getByRole("option", { name: "Checkout Architecture" })).toHaveCount(0);
  await expect(page.getByText("user-jordan", { exact: false })).toHaveCount(0);
  await page.locator("summary").click();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await page.getByLabel("Email").fill("olivia@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("summary")).toHaveText("Olivia");
  await page.getByRole("button", { name: "Demo environment" }).click();
  await page.getByRole("button", { name: "Reset demo" }).click();
  await page.getByRole("button", { name: "Confirm reset" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
});

test("resource grants control editor and viewer actions and expire without disrupting editing", async ({ page }, testInfo) => {
  await page.goto("/");
  await waitForAppReady(page, testInfo.project.name);
  const login = async (email: string, name: string) => {
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("summary")).toHaveText(name);
  };
  const logout = async () => {
    await page.locator("summary").click();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.getByLabel("Email")).toBeVisible();
  };
  await login("maya@example.test", "Maya");
  const statuses = await page.evaluate(async () => {
    const csrf = document.cookie.split("; ").find((cookie) => cookie.startsWith("agentcontext_csrf="))?.split("=")[1];
    const add = async (body: object) => (await fetch("/api/v1/workspaces/workspace-checkout/resource-grants", {
      method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-csrf-token": csrf ?? "" },
      body: JSON.stringify(body)
    })).status;
    return [
      await add({ resourceType: "knowledge-collection", resourceId: "collection-checkout", subjectType: "user", subjectId: "user-sam",
        actions: ["knowledge:update"], effect: "deny", expiresAt: null }),
      await add({ resourceType: "knowledge-document", resourceId: "document-checkout-architecture", subjectType: "user", subjectId: "user-jordan",
        actions: ["knowledge:update"], effect: "allow", expiresAt: new Date(Date.now() + 20000).toISOString() })
    ];
  });
  expect(statuses).toEqual([201, 201]);
  const openDocument = async () => {
    await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
    await page.getByRole("button", { name: "Collections", exact: true }).click();
    await page.getByRole("button", { name: "Checkout Architecture (active)" }).click();
    await page.getByRole("button", { name: "Checkout Architecture (draft)" }).click();
    await expect(page.getByRole("heading", { name: "Document: Checkout Architecture" })).toBeVisible();
  };
  await logout();
  await login("sam@example.test", "Sam");
  await openDocument();
  await page.waitForTimeout(1200);
  await expect(page.getByRole("button", { name: "Update collection" })).toBeDisabled();
  await expect(page.getByLabel("Document title")).toHaveCount(0);
  await expect(page.locator("textarea")).toHaveAttribute("readonly", "");
  await expect(page.getByRole("button", { name: "Save draft" })).toHaveCount(0);
  await logout();
  await login("jordan@example.test", "Jordan");
  await openDocument();
  const markdown = page.locator("textarea");
  await expect(page.getByRole("button", { name: "Save draft" })).toBeEnabled();
  await markdown.fill("# Saved with a resource grant");
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("option", { name: /Revision 2/ })).toHaveCount(1);
  await markdown.fill("# Editing remains focused");
  await markdown.focus();
  await page.waitForTimeout(2200);
  await expect(markdown).toBeFocused();
  await expect(markdown).toHaveValue("# Editing remains focused");
  await expect(page.getByRole("button", { name: "Save draft" })).toHaveCount(0, { timeout: 25000 });
  await expect(markdown).toHaveAttribute("readonly", "");
});

test("clears an open document when its read access is revoked", async ({ page }, testInfo) => {
  await page.goto("/");
  await waitForAppReady(page, testInfo.project.name);
  await page.getByLabel("Email").fill("maya@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("summary")).toHaveText("Maya");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
  await page.getByRole("button", { name: "Collections", exact: true }).click();
  await page.getByRole("button", { name: "Checkout Architecture (active)" }).click();
  await page.getByRole("button", { name: "Checkout Architecture (draft)" }).click();
  await expect(page.getByRole("button", { name: "Save draft" })).toBeEnabled();
  await page.locator("textarea").fill("# Protected unsaved content");
  await expect(page.getByLabel("Markdown preview").first()).toContainText("Protected unsaved content");
  await page.evaluate(() => {
    const state = window as Window & { originalKnowledgeFetch?: typeof fetch };
    state.originalKnowledgeFetch = window.fetch.bind(window);
    window.fetch = (...args) => {
      if (typeof args[0] === "string" && args[0].includes("/permissions/evaluate")) {
        return Promise.resolve(new Response(JSON.stringify({ code: "INTERNAL", message: "Synthetic policy failure", requestId: "test" }),
          { status: 500, headers: { "content-type": "application/json" } }));
      }
      return state.originalKnowledgeFetch!(...args);
    };
  });
  await expect(page.getByRole("alert")).toContainText("Synthetic policy failure");
  await expect(page.getByLabel("Markdown preview").first()).toContainText("Protected unsaved content");
  await page.evaluate(() => {
    const state = window as Window & { originalKnowledgeFetch?: typeof fetch };
    window.fetch = state.originalKnowledgeFetch!;
    delete state.originalKnowledgeFetch;
  });
  await expect(page.getByRole("button", { name: "Save draft" })).toBeEnabled();
  await page.evaluate(() => {
    const state = window as Window & {
      originalKnowledgeFetch?: typeof fetch; releaseRevision?: () => void; revisionHeld?: boolean;
    };
    state.originalKnowledgeFetch = window.fetch.bind(window);
    const held = new Promise<void>((resolve) => { state.releaseRevision = resolve; });
    window.fetch = async (...args) => {
      const response = await state.originalKnowledgeFetch!(...args);
      if (typeof args[0] === "string" && args[0].includes("/revisions")) {
        state.revisionHeld = true;
        await held;
      }
      return response;
    };
  });
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect.poll(() => page.evaluate(() =>
    (window as Window & { revisionHeld?: boolean }).revisionHeld)).toBe(true);
  const grant = await page.evaluate(async () => {
    const csrf = document.cookie.split("; ").find((cookie) => cookie.startsWith("agentcontext_csrf="))?.split("=")[1];
    const response = await fetch("/api/v1/workspaces/workspace-checkout/resource-grants", {
      method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-csrf-token": csrf ?? "" },
      body: JSON.stringify({ resourceType: "knowledge-collection", resourceId: "collection-checkout", subjectType: "user",
        subjectId: "user-maya", actions: ["knowledge:read"], effect: "deny", expiresAt: null })
    });
    const body = await response.json() as { data: { id: string } };
    return { status: response.status, id: body.data.id };
  });
  expect(grant.status).toBe(201);
  await expect(page.getByText("Knowledge access changed. Protected content has been cleared.")).toBeVisible();
  await page.evaluate(() => {
    const state = window as Window & { originalKnowledgeFetch?: typeof fetch; releaseRevision?: () => void };
    state.releaseRevision?.();
    window.fetch = state.originalKnowledgeFetch!;
  });
  await expect(page.locator("textarea")).toHaveCount(0);
  await expect(page.getByLabel("Markdown preview")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Checkout Architecture (active)" })).toHaveCount(0);
  await expect(page.getByText("Protected unsaved content")).toHaveCount(0);
  await page.getByRole("button", { name: "Refresh access" }).click();
  await expect(page.getByRole("heading", { name: "Collections and documents" })).toBeVisible();
  await expect(page.getByText("No collections yet.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Checkout Architecture (active)" })).toHaveCount(0);
  await expect(page.locator("textarea")).toHaveCount(0);
  await expect(page.getByText("Protected unsaved content")).toHaveCount(0);
  const removed = await page.evaluate(async (grantId) => {
    const csrf = document.cookie.split("; ").find((cookie) => cookie.startsWith("agentcontext_csrf="))?.split("=")[1];
    return (await fetch(`/api/v1/workspaces/workspace-checkout/resource-grants/${grantId}`, {
      method: "DELETE", credentials: "same-origin", headers: { "x-csrf-token": csrf ?? "" }
    })).status;
  }, grant.id);
  expect(removed).toBe(204);
  await page.getByRole("button", { name: "Knowledge", exact: true }).click();
  await page.getByRole("button", { name: "Collections", exact: true }).click();
  await page.getByRole("button", { name: "Checkout Architecture (active)" }).click();
  await page.getByRole("button", { name: "Checkout Architecture (draft)" }).click();
  await expect(page.getByRole("button", { name: "Save draft" })).toBeEnabled();
  await page.locator("textarea").fill("# Protected unsaved content");
  await expect(page.getByLabel("Markdown preview").first()).toContainText("Protected unsaved content");
  const statuses = await page.evaluate(async () => {
    const csrf = document.cookie.split("; ").find((cookie) => cookie.startsWith("agentcontext_csrf="))?.split("=")[1];
    const headers = { "content-type": "application/json", "x-csrf-token": csrf ?? "" };
    const promote = await fetch("/api/v1/workspaces/workspace-checkout/members/membership-workspace-checkout-sam", {
      method: "PATCH", credentials: "same-origin", headers, body: JSON.stringify({ role: "owner" })
    });
    const remove = await fetch("/api/v1/workspaces/workspace-checkout/members/membership-workspace-checkout-maya", {
      method: "DELETE", credentials: "same-origin", headers
    });
    return [promote.status, remove.status];
  });
  expect(statuses).toEqual([204, 204]);
  await expect(page.locator("textarea")).toHaveCount(0, { timeout: 10000 });
  await expect(page.getByLabel("Markdown preview")).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Workspace", exact: true })
    .locator("option[value='workspace-checkout']")).toHaveCount(0);
  await expect(page.getByText("Protected unsaved content")).toHaveCount(0);
});
