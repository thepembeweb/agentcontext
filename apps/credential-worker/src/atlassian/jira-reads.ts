import { createHmac, timingSafeEqual } from "node:crypto";
import { atlassianPathId, atlassianProject } from "@agentcontext/contracts/atlassian-verification";
import { jiraIssueReference, jiraNumericId, jiraReadCatalogue, jiraReadLimits, jiraReadOffset, type AtlassianJiraRead } from "@agentcontext/contracts/jira-reads";
import { z } from "zod";
import { AtlassianFailure, jiraSearchPageToken, type AtlassianTransport } from "./transport";

const trust = "untrusted-external" as const;
const name = z.string().min(1).max(256);
const subtype = z.object({ id: atlassianPathId, name });
const issueKey = z.string().regex(/^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,15}$/u);
const time = z.string().max(40).regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:?\d\d)$/u)
  .refine(value => Number.isFinite(Date.parse(value))).transform(value => new Date(value).toISOString());
const project = atlassianProject.extend({ status: name.optional(), archived: z.boolean().optional() }).strip();
const issueIdentity = z.object({
  id: jiraNumericId, key: issueKey,
  fields: z.object({ project: z.object({ id: jiraNumericId, key: name.optional() }), updated: time })
});
const issue = issueIdentity.extend({ fields: issueIdentity.shape.fields.extend({
  project: z.object({ id: jiraNumericId, key: name }), summary: z.string().min(1).max(512),
  status: subtype, issuetype: subtype, priority: subtype.nullable(),
  assignee: z.object({ displayName: name }).nullable(), labels: z.array(z.string().max(255)).max(30),
  created: time, description: z.unknown()
}) });
const adf = z.object({ type: z.literal("doc"), version: z.literal(1), content: z.array(z.unknown()).max(1024) });
const adfNode = z.object({ type: name, text: z.string().optional(), content: z.array(z.unknown()).max(1024).optional() });

function plainText(body: unknown) {
  const root = adf.safeParse(body);
  if (!root.success) throw new AtlassianFailure("malformed-response");
  const pending = [...root.data.content].reverse();
  let seen = 0, output = "";
  while (pending.length > 0 && output.length < jiraReadLimits.text) {
    if (++seen > 1024 || pending.length > 1024) throw new AtlassianFailure("response-limit");
    const node = adfNode.safeParse(pending.pop());
    if (!node.success) throw new AtlassianFailure("malformed-response");
    const { type, text, content } = node.data;
    if (type === "text") {
      if (text === undefined) throw new AtlassianFailure("malformed-response");
      output += text.slice(0, jiraReadLimits.text - output.length);
    } else if (type === "hardBreak" || type === "paragraph") {
      if (output && !output.endsWith("\n")) output += "\n";
    }
    if (content) pending.push(...content.reverse());
  }
  return output.trim();
}

function issueSummary(raw: z.output<typeof issue>) {
  const { fields } = raw;
  return { id: raw.id, key: raw.key, project: fields.project, summary: fields.summary,
    status: fields.status, issueType: fields.issuetype, priority: fields.priority,
    assignee: fields.assignee?.displayName ?? null, labels: fields.labels, createdAt: fields.created, updatedAt: fields.updated };
}

export const jiraOffsetPage = z.object({
  startAt: jiraReadOffset, maxResults: z.number().int().positive().safe(),
  total: z.number().int().nonnegative().safe().optional(), isLast: z.boolean().optional()
});
const page = jiraOffsetPage;
const search = z.object({
  issues: z.array(issueIdentity).max(jiraReadLimits.pageSize), isLast: z.boolean(), nextPageToken: jiraSearchPageToken.optional()
});
const commentPage = page.extend({
  comments: z.array(z.object({
    id: jiraNumericId, body: adf, created: time, updated: time,
    visibility: z.object({ type: z.enum(["group", "role"]), identifier: name }).optional()
  })).max(jiraReadLimits.pageSize)
});
const cursorPayload = z.object({ next: jiraSearchPageToken, page: z.number().int().min(1).lt(jiraReadLimits.pages) }).strict();

function searchCursor(key: Uint8Array, context: unknown) {
  const signature = (payload: string) => createHmac("sha256", key)
    .update(JSON.stringify(["atlassian-jira-search-cursor-v1", context, payload])).digest();
  return {
    encode(value: z.infer<typeof cursorPayload>) {
      const payload = Buffer.from(JSON.stringify(cursorPayload.parse(value))).toString("base64url");
      return payload + "." + signature(payload).toString("hex");
    },
    decode(cursor: string) {
      const [payload, mac] = cursor.split(".");
      const expected = payload && signature(payload);
      if (!payload || !expected || !mac || !/^[a-f0-9]{64}$/u.test(mac) ||
          !timingSafeEqual(expected, Buffer.from(mac, "hex"))) throw new AtlassianFailure("invalid-query");
      try { return cursorPayload.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))); }
      catch { throw new AtlassianFailure("invalid-query"); }
    }
  };
}

const fields = z.object({ required: z.boolean(), schema: z.object({ type: name }) });
const issueTypes = page.extend({
  issueTypes: z.array(subtype).max(jiraReadLimits.pageSize)
});
const createFields = page.extend({
  fields: z.array(fields.extend({ fieldId: atlassianPathId, schema: fields.shape.schema.optional() })).max(jiraReadLimits.pageSize)
});
const editFields = z.object({ fields: z.record(atlassianPathId, fields) });
const transitions = z.object({ transitions: z.array(z.object({
  id: jiraNumericId, name, to: subtype, fields: z.record(z.string(), z.object({ required: z.boolean() })).optional()
})).max(64) });

export function nextOffset(rowCount: number, returned: z.infer<typeof page>, startAt: number, limit: number) {
  const next = startAt + rowCount;
  const { total, isLast } = returned;
  const moreByTotal = total === undefined ? undefined : next < total;
  if (returned.startAt !== startAt || rowCount > Math.min(returned.maxResults, limit) ||
      (total !== undefined && rowCount > 0 && next > total) ||
      (moreByTotal !== undefined && isLast !== undefined && moreByTotal === isLast)) {
    throw new AtlassianFailure("malformed-response");
  }
  // Without completion metadata, even a short page can be followed by more visible rows.
  const hasMore = isLast === undefined ? moreByTotal ?? rowCount > 0 : !isLast;
  if (!hasMore) return null;
  if (rowCount === 0) throw new AtlassianFailure("malformed-response");
  if (!jiraReadOffset.safeParse(next).success) throw new AtlassianFailure("pagination-limit");
  return next;
}

export async function observeJiraRead(transport: AtlassianTransport, request: AtlassianJiraRead,
  cursorKey: Uint8Array, cursorAuthority: unknown, approved: readonly z.infer<typeof atlassianProject>[]) {
  const { cloudId, operation, args, projects } = request;
  const allowed = new Set(approved.map(item => item.id));
  const readIssue = async (reference: z.infer<typeof jiraIssueReference>, projectId: string) => {
    const { data } = await transport.read({ operation: "jira-issue", cloudId, issue: reference, projection: "identity" },
      issueIdentity, "issue-inaccessible");
    if (data.fields.project.id !== projectId || !allowed.has(projectId) ||
      (jiraNumericId.safeParse(reference).success ? data.id !== reference : data.key !== reference)) {
      throw new AtlassianFailure("issue-inaccessible");
    }
    return data;
  };
  const requireUnchanged = async (original: z.infer<typeof issueIdentity>) => {
    const latest = await readIssue(original.id, original.fields.project.id);
    if (latest.key !== original.key || latest.fields.updated !== original.fields.updated) {
      throw new AtlassianFailure("issue-inaccessible");
    }
  };
  const issueDetails = async (id: string, projectId: string, details: boolean) => {
    const { data } = await transport.read({ operation: "jira-issue", cloudId, issue: id, projection: details ? "detail" : "summary" },
      issue, "issue-inaccessible");
    if (data.id !== id || !allowed.has(projectId) || data.fields.project.id !== projectId) {
      throw new AtlassianFailure("issue-inaccessible");
    }
    return data;
  };
  const finish = (value: unknown) => transport.finish(jiraReadCatalogue[operation].result as z.ZodType<unknown>, value);

  switch (operation) {
    case "jira.projects.list":
      return finish({ trust, projects: approved });
    case "jira.project.get": {
      const { data } = await transport.read({ operation: "jira-project", cloudId, projectId: args.projectId }, project, "project-inaccessible");
      if (data.id !== args.projectId || !allowed.has(data.id) || data.archived || (data.status && data.status !== "live")) {
        throw new AtlassianFailure("project-inaccessible");
      }
      const { id, key, name: label, projectTypeKey } = data;
      return finish({ trust, project: { id, key, name: label, ...(projectTypeKey !== undefined && { projectTypeKey }) } });
    }
    case "jira.issues.search": {
      const limit = args.limit ?? jiraReadLimits.pageSize;
      const cursor = searchCursor(cursorKey, [cursorAuthority, projects, args.text ?? null, limit]);
      const previous = args.cursor === undefined ? null : cursor.decode(args.cursor);
      const { data } = await transport.read({ operation: "jira-search", cloudId, projects, limit, text: args.text,
        next: previous?.next }, search, "issue-inaccessible");
      if (data.issues.length > limit || (!data.isLast && (!data.nextPageToken || data.nextPageToken === previous?.next)) ||
          new Set(data.issues.map(row => row.id)).size !== data.issues.length) throw new AtlassianFailure("malformed-response");
      const current = [];
      for (const row of data.issues) {
        if (!allowed.has(row.fields.project.id)) throw new AtlassianFailure("issue-inaccessible");
        current.push(await issueDetails(row.id, row.fields.project.id, false));
      }
      for (const row of current) await requireUnchanged(row);
      const pageNumber = (previous?.page ?? 0) + 1;
      if (!data.isLast && pageNumber >= jiraReadLimits.pages) throw new AtlassianFailure("pagination-limit");
      // Check the original cursor for token disclosure before changing its encoding.
      const next = data.isLast ? null : cursor.encode({
        next: await transport.finish(jiraSearchPageToken, data.nextPageToken), page: pageNumber
      });
      return finish({ trust, issues: current.map(issueSummary), next });
    }
    case "jira.issue.get": {
      const target = await readIssue(args.issue, args.projectId);
      const current = await issueDetails(target.id, args.projectId, true);
      if (current.key !== target.key) throw new AtlassianFailure("issue-inaccessible");
      await requireUnchanged(current);
      const description = current.fields.description == null ? null : plainText(current.fields.description);
      return finish({ trust, issue: { ...issueSummary(current), description } });
    }
    case "jira.issue.comments.list": {
      const target = await readIssue(args.issue, args.projectId);
      const startAt = args.startAt ?? 0, limit = args.limit ?? jiraReadLimits.pageSize;
      const { data } = await transport.read({ operation: "jira-comments", cloudId, issueId: target.id, startAt, limit },
        commentPage, "issue-inaccessible");
      const next = nextOffset(data.comments.length, data, startAt, limit);
      const comments = data.comments.map(row => ({ id: row.id, body: plainText(row.body), visibility: row.visibility ?? null,
        createdAt: row.created, updatedAt: row.updated }));
      await requireUnchanged(target);
      return finish({ trust, issueId: target.id, comments, next });
    }
    case "jira.issue.transitions.list": {
      const target = await readIssue(args.issue, args.projectId);
      const { data } = await transport.read({ operation: "jira-transitions", cloudId, issueId: target.id },
        transitions, "issue-inaccessible");
      await requireUnchanged(target);
      return finish({ trust, issueId: target.id, transitions: data.transitions.map(row => ({
        id: row.id, name: row.name, destination: row.to, requiresFields: Object.values(row.fields ?? {}).some(field => field.required)
      })) });
    }
    case "jira.issue.create-metadata": {
      const { projectId, issueTypeId } = args;
      const startAt = args.startAt ?? 0, limit = args.limit ?? jiraReadLimits.pageSize;
      const query = { operation: "jira-create-metadata" as const, cloudId, projectId, startAt, limit };
      if (issueTypeId === undefined) {
        const { data } = await transport.read(query, issueTypes, "project-inaccessible");
        return finish({ trust, projectId, issueTypes: data.issueTypes, fields: [],
          next: nextOffset(data.issueTypes.length, data, startAt, limit) });
      }
      const { data } = await transport.read({ ...query, issueTypeId }, createFields, "project-inaccessible");
      return finish({ trust, projectId, issueTypes: [], fields: data.fields.map(row => ({
        id: row.fieldId, required: row.required, type: row.schema?.type ?? null
      })), next: nextOffset(data.fields.length, data, startAt, limit) });
    }
    case "jira.issue.edit-metadata": {
      const target = await readIssue(args.issue, args.projectId);
      const { data } = await transport.read({ operation: "jira-edit-metadata", cloudId, issueId: target.id },
        editFields, "issue-inaccessible");
      const editable = Object.entries(data.fields);
      if (editable.length > 64) throw new AtlassianFailure("response-limit");
      await requireUnchanged(target);
      return finish({ trust, issueId: target.id, fields: editable.map(([id, row]) => ({
        id, required: row.required, type: row.schema.type
      })) });
    }
  }
}
