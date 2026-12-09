import { describe, expect, it, vi } from "vitest";
import { atlassianJiraRead, type AtlassianJiraRead, type JiraReadId } from "@agentcontext/contracts/jira-reads";
import { observeJiraRead } from "./jira-reads";
import { AtlassianTransport, type AtlassianSender } from "./transport";

const clock = { now: () => new Date("2026-01-01T00:00:00.000Z") };
const project = { id: "12345678901234567890", key: "OPS", name: "Operations" };
const another = { id: "21", key: "DEV", name: "Development" };
const unselected = { id: "99", key: "PRIVATE", name: "Private" };
const providerToken = "held-in-protected-custody";
const created = "2026-01-01T00:00:00.000+0000";
const adf = (text: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const issue = (selected = project) => ({
  id: "50", key: "OPS-7", fields: { project: selected, updated: created, created, summary: "Observe service health",
    status: { id: "1", name: "Open" }, issuetype: { id: "2", name: "Task" }, priority: null, labels: [],
    assignee: { displayName: "Alex", emailAddress: "private@example.test" }, description: adf("Service notes"),
    customfield_10002: providerToken }
});
const pin = {
  id: "connector", setupRevision: 1, accessRevision: 1, enrollmentId: "enrollment", configurationRevision: 1,
  grantGeneration: "a".repeat(64), credentialId: "b".repeat(64), credentialVersion: "c".repeat(64), accountId: "account",
  cloudId: "cloud", product: "jira", deadline: clock.now().getTime() + 30_000, requestBudget: 50,
  receipt: { invocationId: "d".repeat(64), attemptId: "d".repeat(64) + ":a1", ordinal: 1,
    fence: { executionId: "execution", simulationGeneration: 1, leaseId: "lease", workerId: "worker", fencingToken: 1 } }
};
function request(operation: JiraReadId, args: unknown, projects = [project.id]) {
  return atlassianJiraRead.parse({ ...pin, operation, args, projects });
}
function fixture(sender: AtlassianSender, projects = [project]) {
  const controller = new AbortController(), send = vi.fn(sender);
  const tracked = new Set<Promise<unknown>>();
  const transport = new AtlassianTransport(send, clock, {
    signal: controller.signal, async assertCurrent() { return controller.signal; },
    beforeDispatch() { controller.signal.throwIfAborted(); },
    trackTransport(work) { tracked.add(work); void work.then(() => tracked.delete(work), () => tracked.delete(work)); }
  }, providerToken, pin.deadline);
  const run = (value: AtlassianJiraRead) => observeJiraRead(transport, value, new Uint8Array(32), ["actor", "connector"], projects);
  return { controller, send, tracked, run };
}

describe("bounded protected Jira reads", () => {
  it("binds enhanced-search pages to the same selected projects and structured query", async () => {
    const projects = [project, another], expected = projects.map(row => row.id);
    const f = fixture(async (url, init) => {
      expect(url.origin).toBe("https://api.atlassian.com");
      expect(init).toMatchObject({ method: "GET", redirect: "error" });
      if (!url.pathname.endsWith("/search/jql")) return Response.json(issue());
      expect(url.searchParams.get("jql")).toBe('project in (' + expected.join(",") + ') AND text ~ "service health" ORDER BY key ASC');
      expect(url.searchParams.get("fields")).toBe("project,updated");
      expect(url.searchParams.get("maxResults")).toBe("1");
      const token = url.searchParams.get("nextPageToken");
      return Response.json(token ? { issues: [], isLast: true } :
        { issues: [issue()], isLast: false, nextPageToken: "provider-cursor" });
    }, projects);
    const args = { text: "service health", limit: 1 };
    const first = await f.run(request("jira.issues.search", args, expected)) as { next: string };
    expect(first).toMatchObject({ issues: [{ id: "50", project: { id: project.id } }], next: expect.any(String) });
    expect(JSON.stringify(first)).not.toMatch(/private@example.test|provider-cursor|held-in-protected-custody/u);
    await expect(f.run(request("jira.issues.search", { ...args, cursor: first.next }, expected)))
      .resolves.toMatchObject({ issues: [], next: null });
    f.send.mockClear();
    await expect(f.run(request("jira.issues.search", { ...args, text: "different", cursor: first.next }, expected)))
      .rejects.toMatchObject({ code: "invalid-query" });
    expect(f.send).not.toHaveBeenCalled();
  });

  it("admits no arbitrary query syntax, URL, expand parameter, or unbounded page", () => {
    const attempts = [
      { ...pin, operation: "jira.issues.search", args: { jql: "project = PRIVATE" } },
      { ...pin, operation: "jira.issues.search", args: { text: 'health" OR project = PRIVATE' } },
      { ...pin, operation: "jira.issue.get", args: { issue: "https://other.example/api", projectId: project.id } },
      { ...pin, operation: "jira.issue.comments.list", args: { issue: "OPS-7", projectId: project.id, expand: "properties" } },
      { ...pin, operation: "jira.issues.search", args: { limit: 500 } },
      { ...pin, operation: "jira.issue.comments.list", args: { issue: "OPS-7", projectId: project.id, startAt: 100 } }
    ];
    for (const changed of attempts) expect(atlassianJiraRead.safeParse({ ...changed, projects: [project.id] }).success).toBe(false);
  });

  it("rejects upstream search results in an unapproved project before resolving their issue data", async () => {
    const f = fixture(async () => Response.json({ isLast: true, issues: [issue(unselected)] }));
    await expect(f.run(request("jira.issues.search", {}))).rejects.toMatchObject({ code: "issue-inaccessible" });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it("returns only provider-visible comments with their original visibility and bounded plain text", async () => {
    const f = fixture(async url => {
      if (!url.pathname.endsWith("/comment")) return Response.json(issue());
      expect(url.pathname).toBe("/ex/jira/cloud/rest/api/3/issue/50/comment");
      expect(url.searchParams.has("expand")).toBe(false);
      expect(url.searchParams.get("maxResults")).toBe("1");
      return Response.json({ startAt: 0, maxResults: 1, total: 2, comments: [{ id: "77", body: adf("x".repeat(2000)),
        created, updated: created, visibility: { type: "role", identifier: "Engineering" }, author: { emailAddress: "hidden" } }] });
    });
    await expect(f.run(request("jira.issue.comments.list", { issue: "OPS-7", projectId: project.id, limit: 1 })))
      .resolves.toEqual({ issueId: "50", trust: "untrusted-external", next: 1, comments: [{
        id: "77", body: "x".repeat(1200), visibility: { type: "role", identifier: "Engineering" },
        createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
      }] });
  });

  it("never lists comments when current issue security conceals the issue", async () => {
    const f = fixture(async () => new Response(null, { status: 404 }));
    await expect(f.run(request("jira.issue.comments.list", { issue: "OPS-7", projectId: project.id })))
      .rejects.toMatchObject({ code: "issue-inaccessible" });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it("projects transitions and creation and edit metadata without field defaults or raw values", async () => {
    const f = fixture(async url => {
      if (url.pathname.endsWith("/issuetypes/2")) return Response.json({ startAt: 0, maxResults: 10, total: 1,
        fields: [{ fieldId: "summary", required: true, schema: { type: "string" }, defaultValue: "concealed" }] });
      if (url.pathname.endsWith("/issuetypes")) return Response.json({ startAt: 0, maxResults: 10, total: 1, issueTypes: [{ id: "2", name: "Task" }] });
      if (url.pathname.endsWith("/editmeta")) return Response.json({ fields: { summary: { required: true, schema: { type: "string" }, defaultValue: "concealed" } } });
      if (url.pathname.endsWith("/transitions")) return Response.json({ transitions: [{ id: "22", name: "Done",
        to: { id: "3", name: "Done" }, fields: { resolution: { required: true } } }] });
      return Response.json(issue());
    });
    const target = { issue: "OPS-7", projectId: project.id };
    const field = { id: "summary", required: true, type: "string" };
    await expect(f.run(request("jira.issue.create-metadata", { projectId: project.id })))
      .resolves.toMatchObject({ issueTypes: [{ id: "2", name: "Task" }], next: null });
    await expect(f.run(request("jira.issue.create-metadata", { projectId: project.id, issueTypeId: "2" })))
      .resolves.toMatchObject({ fields: [field], next: null });
    await expect(f.run(request("jira.issue.edit-metadata", target))).resolves.toEqual({ trust: "untrusted-external", issueId: "50", fields: [field] });
    await expect(f.run(request("jira.issue.transitions.list", target))).resolves.toMatchObject({
      transitions: [{ id: "22", name: "Done", requiresFields: true }]
    });
  });

  it("continues after a full provider-clamped create metadata page without a total", async () => {
    const issueTypes = Array.from({ length: 5 }, (_, index) => ({ id: String(index + 1), name: "Task " + index }));
    const f = fixture(async () => Response.json({ startAt: 0, maxResults: 5, issueTypes }));
    await expect(f.run(request("jira.issue.create-metadata", { projectId: project.id, limit: 10 })))
      .resolves.toMatchObject({ next: 5 });
  });

  it.each([
    { size: 3, total: undefined, next: 3 },
    { size: 5, total: 8, next: 5 },
    { size: 5, total: 5, next: null },
    { size: 0, total: 0, next: null },
    { size: 5, total: undefined, isLast: true, next: null }
  ])("projects a bounded create field page with next=$next", async ({ size, total, isLast, next }) => {
    const fields = Array.from({ length: size }, (_, index) => ({ fieldId: "customfield_" + index, required: false }));
    const f = fixture(async url => {
      expect(url.pathname).toContain("/issuetypes/2");
      return Response.json({ startAt: 0, maxResults: 5, total, isLast, fields });
    });
    const args = { projectId: project.id, issueTypeId: "2", limit: 10 };
    await expect(f.run(request("jira.issue.create-metadata", args))).resolves.toMatchObject({ next });
    if (next !== null) expect(request("jira.issue.create-metadata", { ...args, startAt: next }).args).toMatchObject({ startAt: next });
  });

  it.each([
    { offset: 0, startAt: 1, maxResults: 5, size: 1, code: "malformed-response" },
    { offset: 0, startAt: 0, maxResults: 0, size: 0, code: "malformed-response" },
    { offset: 0, startAt: 0, maxResults: 1.5, size: 1, code: "malformed-response" },
    { offset: 0, startAt: 0, maxResults: 5, size: 6, code: "malformed-response" },
    { offset: 0, startAt: 0, maxResults: 11, size: 11, code: "malformed-response" },
    { offset: 0, startAt: 0, maxResults: 5, size: 2, total: 1, code: "malformed-response" },
    { offset: 0, startAt: 0, maxResults: 5, size: 0, total: 1, code: "malformed-response" },
    { offset: 0, startAt: 0, maxResults: 5, size: 0, isLast: false, code: "malformed-response" },
    { offset: 0, startAt: 0, maxResults: 5, size: 1, total: 2, isLast: true, code: "malformed-response" },
    { offset: 0, startAt: 0, maxResults: 5, size: 1, total: 1, isLast: false, code: "malformed-response" },
    { offset: 99, startAt: 99, maxResults: 5, size: 1, total: 101, code: "pagination-limit" }
  ])("rejects an inconsistent or unbounded comments page %# with $code",
    async ({ offset, startAt, maxResults, size, total, isLast, code }) => {
      const comments = Array.from({ length: size }, (_, index) => ({
        id: String(index + 1), body: adf("Visible"), created, updated: created
      }));
      const f = fixture(async url => url.pathname.endsWith("/comment")
        ? Response.json({ startAt, maxResults, total, isLast, comments }) : Response.json(issue()));
      await expect(f.run(request("jira.issue.comments.list", {
        issue: "OPS-7", projectId: project.id, startAt: offset, limit: 10
      }))).rejects.toMatchObject({ code });
    });

  it("returns contract-valid comment offsets through the final accepted offset", async () => {
    const f = fixture(async url => {
      if (!url.pathname.endsWith("/comment")) return Response.json(issue());
      const startAt = Number(url.searchParams.get("startAt"));
      return Response.json({ startAt, maxResults: 5, total: 100,
        comments: [{ id: String(startAt + 1), body: adf("Visible"), created, updated: created }] });
    });
    const args = { issue: "OPS-7", projectId: project.id, startAt: 98 };
    await expect(f.run(request("jira.issue.comments.list", args))).resolves.toMatchObject({ next: 99 });
    await expect(f.run(request("jira.issue.comments.list", { ...args, startAt: 99 }))).resolves.toMatchObject({ next: null });
  });

  it.each([
    [400, "invalid-query"], [429, "rate-limited"], [302, "malformed-response"], [503, "provider-unavailable"]
  ] as const)("sanitizes Jira HTTP %d as %s", async (status, code) => {
    const f = fixture(async () => new Response(providerToken, { status, headers: { "retry-after": "60" } }));
    await expect(f.run(request("jira.issues.search", {}))).rejects.toMatchObject({ message: code, code });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it("bounds both raw and projected text and rejects token echoes", async () => {
    const target = request("jira.project.get", { projectId: project.id });
    const large = fixture(async () => new Response("{}", { headers: { "content-length": String(2 * 1024 * 1024 + 1) } }));
    await expect(large.run(target)).rejects.toMatchObject({ code: "response-limit" });
    const malformed = fixture(async () => new Response("{"));
    await expect(malformed.run(target)).rejects.toMatchObject({ code: "malformed-response" });
    const leak = fixture(async () => Response.json({ ...project, name: providerToken }));
    await expect(leak.run(target)).rejects.toMatchObject({ code: "malformed-response" });
  });
});
