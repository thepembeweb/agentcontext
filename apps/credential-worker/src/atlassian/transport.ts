import { atlassianOpaqueId, atlassianPathId } from "@agentcontext/contracts/atlassian-verification";
import { jiraIssueReference, jiraNumericId, jiraPageSize, jiraProjectId, jiraReadLimits, jiraSearchFilters } from "@agentcontext/contracts/jira-reads";
import {
  IndependentJiraTaskIssueDto, JiraTaskCreationOperationDto, type IndependentJiraTaskProviderOutcome, type JiraTaskCreationOperation
} from "@agentcontext/contracts/jira-write";
import { interruptible } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

const origin = "https://api.atlassian.com";
export const pageSize = 50;
export const maxPages = 20;
const maxResponseBytes = 2 * 1024 * 1024;
const jiraTaskRequestBytes = 8 * 1024;
const jiraTaskResponseBytes = 16 * 1024;
const requestMs = 5_000;
const operationMs = 30_000;
const maxPhysicalRequests = 2 * (maxPages + 64 + 3);
const transient = new Set([429, 502, 503, 504]);

export type AtlassianFailureCode =
  "invalid-configuration" | "invalid-credential" | "expired-credential" | "insufficient-scope" |
  "account-mismatch" | "site-inaccessible" | "product-inaccessible" | "project-inaccessible" |
  "space-inaccessible" | "page-inaccessible" | "permission-unconfirmed" | "rate-limited" |
  "provider-unavailable" | "malformed-response" | "response-limit" | "pagination-limit" |
  "invalid-query" | "issue-inaccessible" | "authority-denied" | "fresh-approval-required" | "grant-conflict" | "cancelled" | "timeout" |
  "unknown-authorization-exchange" | "unknown-refresh-exchange" | "refresh-storage-pending" | "reauthorization-required";

export class AtlassianFailure extends Error {
  constructor(readonly code: AtlassianFailureCode, readonly retryAt: number | null = null) {
    super(code);
  }
}

export type AtlassianSender = (url: URL, init: RequestInit) => Promise<Response>;
export interface VerificationAuthority {
  readonly signal: AbortSignal;
  /**
   * Verify the exact enrollment and requested operation, then return its local revocation signal.
   * The protected caller must synchronously abort this signal when that validated authority becomes
   * stale locally, including a configuration or exact credential change. Disclosure has its own check.
   */
  assertCurrent(operation: Readonly<Request | JiraTaskCreationOperation> | "disclosure"): Promise<AbortSignal>;
  /** Reserve a request slot. A successful reservation stays consumed if dispatch is then denied. */
  beforeDispatch(): void;
  /** Register the physical work before it can invoke the sender and retain it through cleanup. */
  trackTransport(work: Promise<unknown>): void;
}

const cloud = { cloudId: atlassianPathId };
const cursor = z.string().min(1).max(1024).regex(/^[A-Za-z0-9_+/=.~-]+$/u);
const jiraFieldProjection = {
  identity: "project,updated",
  summary: "project,summary,updated,created,issuetype,status,priority,assignee,labels",
  detail: "project,summary,updated,created,issuetype,status,priority,assignee,labels,description"
} as const;
const offset = z.number().int().nonnegative().max(jiraReadLimits.pageSize * jiraReadLimits.pages - 1);
export const jiraSearchPageToken = z.string().min(1).max(1024).regex(/^[A-Za-z0-9_+/=.~-]+$/u);
const request = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("sites") }).strict(),
  z.object({ operation: z.enum(["jira-identity", "confluence-identity"]), ...cloud }).strict(),
  z.object({ operation: z.literal("jira-projects"), ...cloud,
    startAt: z.number().int().min(0).max(pageSize * maxPages - 1) }).strict(),
  z.object({ operation: z.literal("jira-permission"), ...cloud, id: atlassianOpaqueId, taskCreation: z.literal(true).optional() }).strict(),
  z.object({ operation: z.literal("jira-project"), ...cloud, projectId: jiraProjectId }).strict(),
  z.object({ operation: z.literal("jira-search"), ...cloud,
    projects: z.array(jiraNumericId).min(1).max(jiraReadLimits.projects), limit: jiraPageSize,
    text: jiraSearchFilters.shape.text, next: jiraSearchPageToken.optional() }).strict(),
  z.object({ operation: z.literal("jira-issue"), ...cloud, issue: jiraIssueReference,
    projection: z.enum(["identity", "summary", "detail"]) }).strict(),
  z.object({ operation: z.literal("jira-comments"), ...cloud, issueId: jiraNumericId,
    startAt: offset, limit: jiraPageSize }).strict(),
  z.object({ operation: z.literal("jira-transitions"), ...cloud, issueId: jiraNumericId }).strict(),
  z.object({ operation: z.literal("jira-create-metadata"), ...cloud, projectId: jiraProjectId,
    issueTypeId: jiraNumericId.optional(), startAt: offset, limit: jiraPageSize }).strict(),
  z.object({ operation: z.literal("jira-edit-metadata"), ...cloud, issueId: jiraNumericId }).strict(),
  z.object({ operation: z.literal("confluence-spaces"), ...cloud, cursor: cursor.optional() }).strict(),
  z.object({ operation: z.enum(["confluence-space", "confluence-page", "confluence-page-body"]), ...cloud, id: atlassianPathId }).strict(),
  z.object({ operation: z.enum(["confluence-space-pages", "confluence-descendants"]), ...cloud,
    id: atlassianPathId, cursor: cursor.optional() }).strict()
]);

type Request = z.input<typeof request>;

const createdIssue = z.object({ id: jiraNumericId, key: IndependentJiraTaskIssueDto.shape.issueKey,
  self: z.string().url().max(512) });
const rejectionText = z.string().min(1).max(512);
const taskFieldErrors = z.object({
  project: rejectionText, issuetype: rejectionText, summary: rejectionText, description: rejectionText
}).partial().strict().refine(errors => Object.keys(errors).length > 0);
const validationRejection = z.object({
  errorMessages: z.array(rejectionText).max(16).optional(), errors: taskFieldErrors
}).strict();

function endpoint(operation: z.output<typeof request>) {
  if (operation.operation === "sites") return new URL("/oauth/token/accessible-resources", origin);
  const jira = "/ex/jira/" + operation.cloudId + "/rest/api/3";
  const confluence = "/ex/confluence/" + operation.cloudId + "/wiki";
  switch (operation.operation) {
    case "jira-identity": return new URL(jira + "/myself", origin);
    case "jira-projects": {
      const url = new URL(jira + "/project/search", origin);
      url.search = new URLSearchParams({ status: "live", startAt: String(operation.startAt), maxResults: String(pageSize) }).toString();
      return url;
    }
    case "jira-permission": {
      const url = new URL(jira + "/mypermissions", origin);
      url.search = new URLSearchParams({ projectId: operation.id, permissions: operation.taskCreation ? "BROWSE_PROJECTS,CREATE_ISSUES" : "BROWSE_PROJECTS" }).toString();
      return url;
    }
    case "jira-project":
      return new URL(jira + "/project/" + operation.projectId, origin);
    case "jira-search": {
      const url = new URL(jira + "/search/jql", origin);
      const projectFilter = "project in (" + operation.projects.join(",") + ")";
      const textFilter = operation.text === undefined ? "" : ' AND text ~ "' + operation.text + '"';
      url.searchParams.set("jql", projectFilter + textFilter + " ORDER BY key ASC");
      url.searchParams.set("fields", jiraFieldProjection.identity);
      url.searchParams.set("maxResults", String(operation.limit));
      if (operation.next !== undefined) url.searchParams.set("nextPageToken", operation.next);
      return url;
    }
    case "jira-issue": {
      const url = new URL(jira + "/issue/" + operation.issue, origin);
      url.searchParams.set("fields", jiraFieldProjection[operation.projection]);
      return url;
    }
    case "jira-comments": {
      const url = new URL(jira + "/issue/" + operation.issueId + "/comment", origin);
      url.searchParams.set("startAt", String(operation.startAt));
      url.searchParams.set("maxResults", String(operation.limit));
      url.searchParams.set("orderBy", "created");
      return url;
    }
    case "jira-transitions": {
      const url = new URL(jira + "/issue/" + operation.issueId + "/transitions", origin);
      url.searchParams.set("expand", "transitions.fields");
      return url;
    }
    case "jira-create-metadata": {
      const suffix = operation.issueTypeId ? "/" + operation.issueTypeId : "";
      const url = new URL(jira + "/issue/createmeta/" + operation.projectId + "/issuetypes" + suffix, origin);
      url.searchParams.set("startAt", String(operation.startAt));
      url.searchParams.set("maxResults", String(operation.limit));
      return url;
    }
    case "jira-edit-metadata":
      return new URL(jira + "/issue/" + operation.issueId + "/editmeta", origin);
    case "confluence-identity": return new URL(confluence + "/rest/api/user/current", origin);
    case "confluence-spaces": {
      const url = new URL(confluence + "/api/v2/spaces", origin);
      url.searchParams.set("limit", String(pageSize));
      if (operation.cursor !== undefined) url.searchParams.set("cursor", operation.cursor);
      return url;
    }
    case "confluence-space": return new URL(confluence + "/api/v2/spaces/" + operation.id, origin);
    case "confluence-page": return new URL(confluence + "/api/v2/pages/" + operation.id, origin);
    case "confluence-page-body": {
      const url = new URL(confluence + "/api/v2/pages/" + operation.id, origin);
      url.searchParams.set("body-format", "atlas_doc_format");
      return url;
    }
    case "confluence-space-pages": case "confluence-descendants": {
      const route = operation.operation === "confluence-space-pages" ? "/spaces/" + operation.id + "/pages" :
        "/pages/" + operation.id + "/descendants";
      const url = new URL(confluence + "/api/v2" + route, origin);
      url.searchParams.set("limit", String(pageSize));
      if (operation.cursor !== undefined) url.searchParams.set("cursor", operation.cursor);
      return url;
    }
  }
}

function nextFromLinkHeader(header: string | null) {
  if (!header) return undefined;
  const links = [...header.matchAll(/<([^<>]+)>\s*;\s*rel\s*=\s*"?next"?(?=\s*(?:[;,]|$))/gu)];
  if (links.length > 1 || (links.length === 0 && /rel\s*=\s*["']?next/iu.test(header))) {
    throw new AtlassianFailure("malformed-response");
  }
  return links[0]?.[1];
}

export function confluenceCursor(cloudId: string, header: string | null, next?: string,
  route: { kind: "space-pages" | "descendants"; id: string } | undefined = undefined) {
  const relativePath = "/wiki/api/v2" + (!route ? "/spaces" : route.kind === "space-pages" ?
    "/spaces/" + atlassianPathId.parse(route.id) + "/pages" : "/pages/" + atlassianPathId.parse(route.id) + "/descendants");
  const parse = (link: string | undefined) => {
    if (link === undefined) return undefined;
    const exactPath = "/ex/confluence/" + cloudId + relativePath;
    if (link.length > 2048 || /[\\#]/u.test(link) || [...link].some(char => char.charCodeAt(0) <= 32)) {
      throw new AtlassianFailure("malformed-response");
    }
    const question = link.indexOf("?");
    const target = link.slice(0, question);
    // Compare the raw path before URL could normalize encoded slashes, dot segments or a different origin.
    if (question < 0 || ![exactPath, relativePath, origin + exactPath].includes(target)) {
      throw new AtlassianFailure("malformed-response");
    }
    const query = new URLSearchParams(link.slice(question + 1));
    const parsed = cursor.safeParse(query.get("cursor"));
    if (!parsed.success || query.getAll("cursor").length !== 1 || query.getAll("limit").length > 1
        || (query.has("limit") && query.get("limit") !== String(pageSize))
        || [...query.keys()].some(key => key !== "cursor" && key !== "limit")) {
      throw new AtlassianFailure("malformed-response");
    }
    return parsed.data;
  };
  const fromBody = parse(next);
  const fromHeader = parse(nextFromLinkHeader(header));
  if (fromBody && fromHeader && fromBody !== fromHeader) throw new AtlassianFailure("malformed-response");
  return fromBody ?? fromHeader;
}

function retryTime(value: string | null, now: number) {
  if (value === null) return null;
  const time = /^\d{1,8}$/u.test(value) ? now + Number(value) * 1000
    : /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(value) ? Date.parse(value) : NaN;
  return Number.isSafeInteger(time) ? Math.max(time, now) : null;
}

export async function readAtlassianJson(response: Response, signal: AbortSignal, limit = maxResponseBytes): Promise<unknown> {
  const size = response.headers.get("content-length");
  if (size !== null && /^\d+$/u.test(size) && Number(size) > limit) {
    throw new AtlassianFailure("response-limit");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new AtlassianFailure("malformed-response");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const body = new Uint8Array(limit);
  let bytes = 0;
  let disposal: Promise<void> | undefined;
  const cancel = () => { disposal ??= reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      if (bytes + value.byteLength > limit) throw new AtlassianFailure("response-limit");
      body.set(value, bytes);
      bytes += value.byteLength;
    }
    return JSON.parse(decoder.decode(body.subarray(0, bytes))) as unknown;
  } catch (error) {
    if (error instanceof AtlassianFailure) throw error;
    throw new AtlassianFailure("malformed-response");
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    await disposal;
    reader.releaseLock();
  }
}

export class AtlassianTransport {
  private readonly deadline: number;
  private readonly signal: AbortSignal;
  private reservations = 0;

  constructor(private readonly send: AtlassianSender, private readonly clock: Clock,
    private readonly authority: VerificationAuthority, private readonly token: string,
    private readonly expiresAt: number) {
    this.deadline = clock.now().getTime() + operationMs;
    this.signal = AbortSignal.any([authority.signal, AbortSignal.timeout(operationMs)]);
  }

  private check(signal = this.signal, deadline = this.deadline) {
    if (this.authority.signal.aborted) throw new AtlassianFailure("cancelled");
    const now = this.clock.now().getTime();
    if (signal.aborted || now >= this.deadline || now >= deadline) throw new AtlassianFailure("timeout");
    if (now >= this.expiresAt) throw new AtlassianFailure("expired-credential");
  }

  private async currentFence(operation: Parameters<VerificationAuthority["assertCurrent"]>[0], signal = this.signal) {
    this.check(signal);
    let fence: AbortSignal;
    try {
      fence = await interruptible(this.authority.assertCurrent(operation), signal);
    } catch {
      this.check(signal);
      throw new AtlassianFailure("authority-denied");
    }
    this.check(signal);
    if (!(fence instanceof AbortSignal)) throw new AtlassianFailure("authority-denied");
    return fence;
  }

  private requireFence(fence: AbortSignal) {
    if (fence.aborted) throw new AtlassianFailure("authority-denied");
  }

  private async physical(url: URL, signal: AbortSignal) {
    let response: Response | undefined;
    try {
      try {
        response = await this.send(new URL(url), {
          method: "GET", redirect: "error", signal,
          headers: { accept: "application/json", authorization: "Bearer " + this.token }
        });
      } catch {
        throw new AtlassianFailure("provider-unavailable");
      }
      this.check(signal);
      if (response.redirected || (response.status >= 300 && response.status < 400)
        || (response.url && response.url !== url.href)) throw new AtlassianFailure("malformed-response");
      return {
        status: response.status,
        retryAt: retryTime(response.headers.get("retry-after"), this.clock.now().getTime()),
        link: response.headers.get("link"),
        data: response.ok ? await readAtlassianJson(response, signal) : undefined
      };
    } finally {
      if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
    }
  }

  private async taskOutcome(response: Response, url: URL, operation: JiraTaskCreationOperation): Promise<IndependentJiraTaskProviderOutcome> {
    const unknown = { status: "unknown", code: "unobserved" } as const;
    const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (response.redirected || (response.url && response.url !== url.href) ||
        ![201, 400].includes(response.status) || contentType !== "application/json") return unknown;
    const data = await readAtlassianJson(response, AbortSignal.timeout(requestMs), jiraTaskResponseBytes);
    if (response.status === 400) return validationRejection.safeParse(data).success ? { status: "rejected" } : unknown;
    const result = createdIssue.safeParse(data);
    if (!result.success || !result.data.key.startsWith(operation.projectKey + "-")) return unknown;
    const self = new URL(result.data.self);
    const suffix = "/rest/api/3/issue/" + result.data.id;
    if (self.protocol !== "https:" || self.username || self.password || self.port || self.search || self.hash ||
        !(self.origin === url.origin && self.pathname === url.pathname + "/" + result.data.id ||
          self.hostname.endsWith(".atlassian.net") && self.pathname === suffix)) return unknown;
    const { project, issuetype } = operation.body.fields;
    const issue = IndependentJiraTaskIssueDto.parse({ provider: "atlassian-jira", projectId: project.id,
      issueTypeId: issuetype.id, issueId: result.data.id, issueKey: result.data.key });
    return JSON.stringify(issue).includes(this.token) ? unknown : { status: "confirmed", issue };
  }

  async createJiraTask(raw: JiraTaskCreationOperation, fixture: AtlassianSender,
    issue: (budget: { signal: AbortSignal; remainingMS(): number }) => Promise<number>,
    settle: (outcome: IndependentJiraTaskProviderOutcome) => Promise<void>) {
    const operation = Object.freeze(JiraTaskCreationOperationDto.parse(raw));
    const body = JSON.stringify(operation.body);
    if (Buffer.byteLength(body, "utf8") > jiraTaskRequestBytes || body.includes(this.token)) {
      throw new AtlassianFailure("invalid-configuration");
    }
    const url = new URL("/ex/jira/" + operation.cloudId + "/rest/api/3/issue", origin);
    const deadline = Math.min(this.deadline, this.expiresAt, this.clock.now().getTime() + requestMs);
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(requestMs)]);
    const fence = await this.currentFence(operation, signal);
    const dispatchSignal = AbortSignal.any([signal, fence]);
    const unresolved = () => ({ status: "unknown", code: this.authority.signal.aborted || fence.aborted ? "cancelled" :
      signal.aborted || this.clock.now().getTime() >= deadline ? "timeout" : "unobserved" } as const);
    let tracking = false, admitted = false;
    const physical = Promise.resolve().then(async () => {
      if (!tracking) throw new AtlassianFailure("authority-denied");
      this.check(dispatchSignal, deadline);
      this.requireFence(fence);
      this.authority.beforeDispatch();
      const authorizedUntil = await issue({ signal: dispatchSignal,
        remainingMS: () => dispatchSignal.aborted ? 0 : deadline - this.clock.now().getTime() });
      admitted = true;
      let response: Response | undefined;
      let outcome: IndependentJiraTaskProviderOutcome;
      try {
        this.check(dispatchSignal, Math.min(deadline, authorizedUntil));
        this.requireFence(fence);
        response = await fixture(new URL(url), { method: "POST", redirect: "error", signal: dispatchSignal, body,
          headers: { accept: "application/json", "content-type": "application/json", authorization: "Bearer " + this.token } });
        outcome = await this.taskOutcome(response, url, operation);
      } catch {
        outcome = unresolved();
      } finally {
        if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
      }
      await settle(outcome);
    });
    void physical.catch(() => {});
    this.authority.trackTransport(physical);
    tracking = true;
    try {
      await interruptible(physical, dispatchSignal);
    } catch (error) {
      if (!admitted) throw error;
      // The tracked provider callback may still bring attributable evidence to custody.
      await settle(unresolved());
    }
  }

  async finish<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, projection: unknown): Promise<T> {
    const result = schema.safeParse(projection);
    if (!result.success || JSON.stringify(result.data).includes(this.token)) {
      throw new AtlassianFailure("malformed-response");
    }
    const fence = await this.currentFence("disclosure");
    this.check();
    this.requireFence(fence);
    return result.data;
  }

  async read<T>(operation: Request, schema: z.ZodType<T, z.ZodTypeDef, unknown>, inaccessible: AtlassianFailureCode):
    Promise<{ data: T; link: string | null }> {
    const parsed = request.safeParse(operation);
    if (!parsed.success) throw new AtlassianFailure("invalid-configuration");
    const exactOperation = Object.freeze(parsed.data);
    const url = endpoint(exactOperation);
    for (let attempt = 0; attempt < 2; attempt++) {
      const requestDeadline = this.clock.now().getTime() + requestMs;
      const signal = AbortSignal.any([this.signal, AbortSignal.timeout(requestMs)]);
      const fence = await this.currentFence(exactOperation, signal);
      this.check(signal, requestDeadline);
      this.requireFence(fence);
      // Register before reserving a request. The registered work includes cleanup after local cancellation.
      let tracking = false;
      const physical = Promise.resolve().then(() => {
        if (!tracking) throw new AtlassianFailure("authority-denied");
        this.check(signal, requestDeadline);
        this.requireFence(fence);
        if (this.reservations >= maxPhysicalRequests) throw new AtlassianFailure("pagination-limit");
        try { this.authority.beforeDispatch(); }
        catch { throw new AtlassianFailure("authority-denied"); }
        this.reservations++;
        this.check(signal, requestDeadline);
        this.requireFence(fence);
        // physical invokes the sender synchronously before its first await.
        return this.physical(url, signal);
      });
      void physical.catch(() => {});
      try { this.authority.trackTransport(physical); }
      catch { throw new AtlassianFailure("authority-denied"); }
      tracking = true;
      const response = await interruptible(physical, signal).catch((error: unknown) => {
        this.check(signal, requestDeadline);
        throw error;
      });
      this.check(signal, requestDeadline);
      if (response.status >= 200 && response.status < 300) {
        const result = schema.safeParse(response.data);
        if (!result.success) throw new AtlassianFailure("malformed-response");
        this.check(signal, requestDeadline);
        return { data: result.data, link: response.link };
      }
      const wait = response.retryAt === null ? Infinity : Math.max(0, response.retryAt - this.clock.now().getTime());
      if (attempt === 0 && transient.has(response.status) && wait <= 1_000
          && this.clock.now().getTime() + wait < Math.min(this.deadline, this.expiresAt)) {
        if (wait > 0) {
          await interruptible(delay(wait, undefined, { signal: this.signal }), this.signal).catch(() => this.check());
        }
        continue;
      }
      if (response.status === 401) throw new AtlassianFailure("invalid-credential");
      if ([403, 404].includes(response.status)) throw new AtlassianFailure(inaccessible);
      if (response.status === 400 && exactOperation.operation === "jira-search") throw new AtlassianFailure("invalid-query");
      if (response.status === 429) throw new AtlassianFailure("rate-limited", response.retryAt);
      if (response.status >= 500) throw new AtlassianFailure("provider-unavailable", response.retryAt);
      throw new AtlassianFailure("malformed-response");
    }
    throw new AtlassianFailure("provider-unavailable");
  }
}
