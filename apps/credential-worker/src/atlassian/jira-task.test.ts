import { IndependentJiraTaskMutationDto, JiraTaskCreationOperationDto } from "@agentcontext/contracts/jira-write";
import { expect, it, vi } from "vitest";
import { buildJiraTaskOperation, verifyJiraTaskMetadata } from "./jira-task";
import { AtlassianTransport, type AtlassianSender } from "./transport";

const digest = "a".repeat(64);
const target = IndependentJiraTaskMutationDto.shape.target.parse({
  binding: { id: "jira", setupRevision: 1, accessRevision: 2, enrollmentId: "enrollment", configurationRevision: 1,
    grantGeneration: digest, credentialId: digest, credentialVersion: digest, accountId: "operator", cloudId: "selected", product: "jira" },
  profile: "jira-task-create-v1", configurationId: "app", projectId: "123", organisationPolicyRevision: 1,
  creation: { issueTypeId: "456", fieldsHash: digest }
});
const args = { projectKey: "CHECKOUT", summary: "Review the checkout incident", description: "Preserve “safe” text & punctuation." };
const request = buildJiraTaskOperation({ target, args });
const clock = { now: () => new Date("2026-01-01T00:00:00Z") };

function transport(send: AtlassianSender, signal = new AbortController().signal, time = clock) {
  const register = vi.fn(), reserve = vi.fn(), assertCurrent = vi.fn(async () => signal);
  return { reserve, register, assertCurrent, client: new AtlassianTransport(send, time, {
    signal, assertCurrent, trackTransport: register, beforeDispatch: reserve
  }, "fixture-access", time.now().getTime() + 10_000) };
}

it("encodes only the four approved Jira fields with literal ADF text", () => {
  expect(request).toEqual({ operation: "jira-task-create", cloudId: "selected", projectKey: "CHECKOUT", body: { fields: {
    project: { id: "123" }, issuetype: { id: "456" }, summary: args.summary,
    description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: args.description }] }] }
  } } });
  expect(JiraTaskCreationOperationDto.safeParse({ ...request, body: { ...request.body, transition: {} } }).success).toBe(false);
  expect(() => buildJiraTaskOperation({ target, args: { ...args, description: "control\ntext" } })).toThrow();
});

it("verifies a complete Task metadata selection and hashes the same fields across page order", async () => {
  const fields = Object.entries({ project: "project", issuetype: "issuetype", summary: "string", description: "string" })
    .map(([fieldId, type]) => ({ fieldId, schema: { type, system: fieldId }, required: true, operations: ["set"] }));
  const sender = (order: typeof fields) => transport(async (url, init) => {
    expect(init.method).toBe("GET");
    const startAt = Number(url.searchParams.get("startAt"));
    if (url.pathname.endsWith("/issuetypes")) return Response.json({
      issueTypes: [startAt === 0 ? { id: "100", name: "Bug", subtask: false } : { id: "456", name: "Task", subtask: false }],
      startAt, maxResults: 1, total: 2
    });
    expect(url.pathname).toBe("/ex/jira/selected/rest/api/3/issue/createmeta/123/issuetypes/456");
    return Response.json({ fields: order.slice(startAt, startAt + 2), startAt, maxResults: 2, total: 4 });
  }).client;
  const first = await verifyJiraTaskMetadata(sender(fields), "selected", "123");
  expect(first).toMatchObject({ issueTypeId: "456", fieldsHash: expect.stringMatching(/^[a-f0-9]{64}$/u) });
  await expect(verifyJiraTaskMetadata(sender([...fields].reverse()), "selected", "123")).resolves.toEqual(first);
});

it("registers physical work before durable issue and sends nothing when the issue transaction rejects", async () => {
  const get = vi.fn<AtlassianSender>(), post = vi.fn<AtlassianSender>(), settle = vi.fn(async () => {});
  const { client, register, reserve } = transport(get);
  const issue = vi.fn(async () => {
    expect(register).toHaveBeenCalledTimes(1);
    expect(reserve).toHaveBeenCalledTimes(1);
    throw new Error("revoked before issue");
  });
  await expect(client.createJiraTask(request, post, issue, settle)).rejects.toThrow("revoked before issue");
  expect(get).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
  expect(settle).not.toHaveBeenCalled();
});

it.each([
  ["oversized JSON", () => Response.json({ excessive: "a".repeat(17_000) }, { status: 201 })],
  ["mismatched self", () => Response.json({ id: "789", key: "CHECKOUT-1", self: "https://test.atlassian.net/rest/api/3/issue/234" }, { status: 201 })],
  ["unattributed bad request", () => Response.json({ errorMessages: ["Unrecognized rejection"] }, { status: 400 })],
  ["unrecognized HTTP rejection", () => Response.json({ errors: { summary: "Rejected" } }, { status: 422 })]
])("keeps %s unknown after the only Jira POST", async (_name, response) => {
  const sender = vi.fn<AtlassianSender>(async () => response());
  const { client } = transport(vi.fn<AtlassianSender>());
  const settle = vi.fn(async () => {});
  await client.createJiraTask(request, sender, async () => clock.now().getTime() + 1000, settle);
  expect(sender).toHaveBeenCalledTimes(1);
  expect(settle).toHaveBeenCalledExactlyOnceWith({ status: "unknown", code: "unobserved" });
});

it("classifies a lost response past the physical request deadline without a second POST", async () => {
  let now = clock.now().getTime();
  const sender = vi.fn<AtlassianSender>(async () => {
    now += 5_001;
    throw new Error("fixture response missing");
  });
  const { client } = transport(vi.fn<AtlassianSender>(), undefined, { now: () => new Date(now) });
  const settle = vi.fn(async () => {});
  await client.createJiraTask(request, sender, async () => now + 8000, settle);
  expect(sender).toHaveBeenCalledTimes(1);
  expect(settle).toHaveBeenCalledExactlyOnceWith({ status: "unknown", code: "timeout" });
});
