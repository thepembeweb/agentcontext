import { atlassianPathId } from "@agentcontext/contracts/atlassian-verification";
import { jiraNumericId, jiraReadLimits } from "@agentcontext/contracts/jira-reads";
import {
  IndependentJiraTaskMetadataDto, JiraTaskCreationOperationDto, type IndependentJiraTaskMutation
} from "@agentcontext/contracts/jira-write";
import { canonicalJson, sha256 } from "@agentcontext/domain";
import { z } from "zod";
import { jiraOffsetPage, nextOffset } from "./jira-reads";
import { AtlassianFailure, type AtlassianTransport } from "./transport";

const type = z.object({
  id: jiraNumericId, name: z.string().min(1).max(256), subtask: z.boolean(),
  hierarchyLevel: z.number().int().optional()
});
const field = z.object({
  fieldId: atlassianPathId, required: z.boolean(), hasDefaultValue: z.boolean().optional(),
  schema: z.object({ type: z.string().min(1).max(64), system: z.string().max(64).optional() }).optional(),
  operations: z.array(z.string().min(1).max(32)).max(16).optional()
});
const typePage = jiraOffsetPage.required({ total: true }).extend({
  issueTypes: z.array(type).max(jiraReadLimits.pageSize)
});
const fieldPage = jiraOffsetPage.required({ total: true }).extend({
  fields: z.array(field).max(jiraReadLimits.pageSize)
});
const fieldTypes = { project: "project", issuetype: "issuetype", summary: "string", description: "string" } as const;
const metadataPages = 4;

async function complete<T extends { startAt: number; maxResults: number; total: number; isLast?: boolean | undefined }, R>(
  read: (offset: number) => Promise<T>, rows: (page: T) => R[], key: (row: R) => string
) {
  const found = new Map<string, R>();
  let total: number | undefined;
  let offset = 0;
  for (let page = 0; page < metadataPages; page++) {
    const data = await read(offset);
    total ??= data.total;
    const items = rows(data);
    if (data.total !== total || offset + items.length > total) throw new AtlassianFailure("malformed-response");
    for (const row of items) {
      const id = key(row);
      if (found.has(id)) throw new AtlassianFailure("malformed-response");
      found.set(id, row);
    }
    const next = nextOffset(items.length, data, offset, jiraReadLimits.pageSize);
    if (next === null) return found;
    offset = next;
  }
  throw new AtlassianFailure("pagination-limit");
}

export async function verifyJiraTaskMetadata(transport: AtlassianTransport, cloudId: string, projectId: string) {
  const query = { operation: "jira-create-metadata" as const, cloudId, projectId, limit: jiraReadLimits.pageSize };
  const types = await complete(async startAt =>
    (await transport.read({ ...query, startAt }, typePage, "project-inaccessible")).data, page => page.issueTypes, row => row.id);
  const tasks = [...types.values()].filter(row => row.name === "Task" && !row.subtask &&
    (row.hierarchyLevel === undefined || row.hierarchyLevel === 0));
  const task = tasks[0];
  if (!task || tasks.length !== 1) throw new AtlassianFailure("permission-unconfirmed");
  const fields = await complete(async startAt =>
    (await transport.read({ ...query, issueTypeId: task.id, startAt }, fieldPage, "project-inaccessible")).data,
    page => page.fields, row => row.fieldId);
  for (const row of fields.values()) {
    if (row.required && !Object.hasOwn(fieldTypes, row.fieldId)) throw new AtlassianFailure("permission-unconfirmed");
  }
  const allowed = Object.entries(fieldTypes).map(([id, kind]) => {
    const row = fields.get(id);
    if (!row?.schema || row.schema.type !== kind || row.schema.system !== id || !row.operations?.includes("set")) {
      throw new AtlassianFailure("permission-unconfirmed");
    }
    return { id, kind, required: row.required, hasDefaultValue: row.hasDefaultValue ?? false };
  });
  return transport.finish(IndependentJiraTaskMetadataDto, {
    issueTypeId: task.id, fieldsHash: await sha256(canonicalJson(allowed))
  });
}

export function buildJiraTaskOperation({ target, args }: Pick<IndependentJiraTaskMutation, "target" | "args">) {
  return JiraTaskCreationOperationDto.parse({
    operation: "jira-task-create", cloudId: target.binding.cloudId, projectKey: args.projectKey,
    body: { fields: {
      project: { id: target.projectId }, issuetype: { id: target.creation.issueTypeId }, summary: args.summary,
      description: { version: 1, type: "doc", content: [
        { type: "paragraph", content: [{ type: "text", text: args.description }] }
      ] }
    } }
  });
}
