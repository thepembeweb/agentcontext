import { createHash } from "node:crypto";
import {
  atlassianConnection, atlassianFingerprint, atlassianIndependentScope, atlassianInstant, atlassianOpaqueId,
  atlassianPage, atlassianPathId, atlassianProject, atlassianSelection, atlassianSiteDiscovery, atlassianSpace,
  atlassianVerificationResult
} from "@agentcontext/contracts/atlassian-verification";
import type { AtlassianVerificationResult } from "@agentcontext/contracts/atlassian-verification";
import { credentialBinding, credentialIdentity, reference } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";
import { z } from "zod";
import { atlassianBearer } from "./authentication";
import { AtlassianFailure, AtlassianTransport, confluenceCursor, maxPages, pageSize } from "./transport";
import type { AtlassianSender, VerificationAuthority } from "./transport";

const enrollment = z.object({
  connection: atlassianConnection, scope: atlassianIndependentScope, credential: reference,
  originId: credentialBinding.shape.originId,
  selection: atlassianSelection
}).strict().superRefine(({ connection, scope, credential, selection, originId }, context) => {
  const expected = credentialIdentity({
    organisationId: scope.organisationId, connectorId: scope.connectorId,
    workspaceId: scope.workspaceId, ownerId: scope.ownerId, originId,
    provider: connection.product, authentication: connection.authentication
  });
  if (selection.product !== connection.product || credential.credentialId !== expected
      || credential.organisationId !== scope.organisationId) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Inconsistent Atlassian enrollment" });
  }
});

export type AtlassianVerificationEnrollment = z.infer<typeof enrollment>;
type Enrollment = AtlassianVerificationEnrollment;
interface AtlassianAuthority extends VerificationAuthority {
  /** Supply the current enrollment independently. Each authority signal must cover this exact enrollment. */
  readonly enrollment: Enrollment;
}

const grantSchema = z.object({
  bindingFingerprint: atlassianFingerprint, accessToken: atlassianBearer, expiresAt: atlassianInstant
}).strict();
const approvedSiteUrl = z.string().max(256).regex(/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net\/?$/iu)
  .transform(value => new URL(value).origin);
const scopeString = z.string().max(128).regex(/^[a-z][a-z0-9.:_-]*$/u);
const sites = z.array(z.object({
  id: atlassianPathId, name: atlassianSiteDiscovery.shape.sites.element.shape.name,
  url: approvedSiteUrl, scopes: z.array(scopeString).min(1).max(128),
  // Accessible resources does not prove organisation membership. An organisation claim is ambiguous.
  organisationId: z.never().optional(), organizationId: z.never().optional(), orgId: z.never().optional()
})).max(256);
const scopeByProduct = { jira: ["read:jira-user", "read:jira-work"], confluence: ["read:confluence-user", "read:space:confluence"] };
const jiraIdentity = z.object({ accountId: atlassianOpaqueId, active: z.boolean() });
const confluenceIdentity = z.object({ accountId: atlassianOpaqueId, type: z.literal("known") });
const project = atlassianProject.extend({
  archived: z.boolean().optional(), status: z.enum(["live", "archived", "deleted"]).optional()
}).strip();
const projectPage = z.object({
  startAt: z.number().int().nonnegative().safe(),
  maxResults: z.number().int().min(1).max(pageSize), isLast: z.boolean(),
  values: z.array(project).max(pageSize)
});
const jiraPermission = z.object({
  permissions: z.object({ BROWSE_PROJECTS: z.object({ key: z.literal("BROWSE_PROJECTS"), havePermission: z.boolean() }) })
});
const space = atlassianSpace.strip();
const spacePage = z.object({
  results: z.array(space).max(pageSize),
  _links: z.object({ next: z.string().max(2048).optional() }).optional()
});
const pageResponse = z.object({
  id: atlassianPage.shape.id, spaceId: atlassianPage.shape.spaceId,
  parentId: atlassianPage.shape.parentId.optional(),
  version: z.object({ number: atlassianPage.shape.version }),
  status: z.literal("current")
});

function configurationFingerprint(value: Enrollment) {
  return createHash("sha256").update(JSON.stringify([
    "atlassian-verification-v1", value.connection, value.scope, value.credential, value.originId, value.selection
  ])).digest("hex");
}

/** For a protected caller binding a verified OAuth response to the current enrollment. */
export function atlassianEnrollmentFingerprint(value: unknown) {
  const parsed = enrollment.safeParse(value);
  if (!parsed.success) throw new AtlassianFailure("invalid-configuration");
  return configurationFingerprint(parsed.data);
}

function knownProducts(scopes: readonly string[]) {
  return (["jira", "confluence"] as const).filter(product => scopes.some(scope =>
    scope.endsWith(":" + product) ||
    (product === "jira" ? /^(?:read|write|manage):jira-/u.test(scope) : /^(?:read|write|manage|search):confluence-/u.test(scope))
  ));
}

async function observeSites(transport: AtlassianTransport, connection: Enrollment["connection"], needsPage: boolean) {
  const { data } = await transport.read({ operation: "sites" }, sites, "site-inaccessible");
  const siteIds = new Map<string, string>();
  const productSites = new Map<string, (typeof data)[number]>();
  const observed = new Set<string>();
  for (const site of data) {
    const products = knownProducts(site.scopes);
    const url = siteIds.get(site.id);
    if ((url !== undefined && url !== site.url) || site.scopes.length !== new Set(site.scopes).size) {
      throw new AtlassianFailure("malformed-response");
    }
    siteIds.set(site.id, site.url);
    for (const product of products) {
      const key = product + ":" + site.id;
      if (observed.has(key)) throw new AtlassianFailure("malformed-response");
      observed.add(key);
      if (product === connection.product) productSites.set(site.id, site);
    }
  }
  if (!siteIds.has(connection.cloudId)) throw new AtlassianFailure("site-inaccessible");
  const selected = productSites.get(connection.cloudId);
  if (!selected) throw new AtlassianFailure("product-inaccessible");
  const required = [...scopeByProduct[connection.product], ...(needsPage ? ["read:page:confluence"] : [])];
  const eligible = (site: (typeof data)[number]) => required.every(scope => site.scopes.includes(scope));
  if (!eligible(selected)) throw new AtlassianFailure("insufficient-scope");
  return {
    sites: [{ cloudId: selected.id, name: selected.name }],
    availableSiteCount: [...productSites.values()].filter(eligible).length
  };
}

function appendUnique<T extends { id: string }>(resources: Map<string, T>, page: readonly T[]) {
  for (const item of page) {
    if (resources.has(item.id)) throw new AtlassianFailure("malformed-response");
    resources.set(item.id, item);
  }
}

function requireSelected<T>(resources: ReadonlyMap<string, T>, id: string, complete: boolean,
  unavailable: "space-inaccessible" | "project-inaccessible") {
  const value = resources.get(id);
  if (!value) throw new AtlassianFailure(complete ? unavailable : "pagination-limit");
  return value;
}

async function observeJira(transport: AtlassianTransport, connection: Enrollment["connection"], ids: readonly string[]) {
  const { cloudId, accountId } = connection;
  const identity = await transport.read({ operation: "jira-identity", cloudId }, jiraIdentity, "product-inaccessible");
  if (identity.data.accountId !== accountId) throw new AtlassianFailure("account-mismatch");
  if (!identity.data.active) throw new AtlassianFailure("invalid-credential");
  const resources = new Map<string, z.output<typeof project>>();
  let startAt = 0;
  let complete = false;
  for (let index = 0; index < maxPages; index++) {
    const { data } = await transport.read({ operation: "jira-projects", cloudId, startAt }, projectPage, "product-inaccessible");
    if (data.startAt !== startAt || data.values.length > data.maxResults || (!data.isLast && data.values.length === 0)) {
      throw new AtlassianFailure("malformed-response");
    }
    appendUnique(resources, data.values);
    complete = data.isLast;
    if (complete) break;
    // Jira's nextPage is display data. The next request uses only the verified offset and fixed route.
    startAt += data.values.length;
  }
  const selected = ids.map(id => requireSelected(resources, id, complete, "project-inaccessible"));
  const projects = [];
  for (const item of selected) {
    if (item.archived || (item.status && item.status !== "live")) throw new AtlassianFailure("project-inaccessible");
    const { data } = await transport.read({ operation: "jira-permission", cloudId, id: item.id }, jiraPermission, "permission-unconfirmed");
    if (!data.permissions.BROWSE_PROJECTS.havePermission) throw new AtlassianFailure("permission-unconfirmed");
    projects.push({
      id: item.id, key: item.key, name: item.name,
      ...(item.projectTypeKey !== undefined && { projectTypeKey: item.projectTypeKey }),
      observation: "browse-projects" as const
    });
  }
  return { complete, projects };
}

type ConfluenceSelection = Extract<Enrollment["selection"], { product: "confluence" }>["selection"];

async function observeConfluence(transport: AtlassianTransport, connection: Enrollment["connection"],
  selection: ConfluenceSelection) {
  const { cloudId, accountId } = connection;
  const identity = await transport.read({ operation: "confluence-identity", cloudId }, confluenceIdentity, "product-inaccessible");
  if (identity.data.accountId !== accountId) throw new AtlassianFailure("account-mismatch");
  const resources = new Map<string, z.output<typeof space>>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let complete = false;
  for (let index = 0; index < maxPages; index++) {
    const { data, link } = await transport.read({ operation: "confluence-spaces", cloudId, cursor }, spacePage, "product-inaccessible");
    appendUnique(resources, data.results);
    cursor = confluenceCursor(cloudId, link, data._links?.next);
    if (cursor === undefined) {
      complete = true;
      break;
    }
    if (cursors.has(cursor)) throw new AtlassianFailure("malformed-response");
    cursors.add(cursor);
  }
  const ids = selection.kind === "spaces" ? selection.spaceIds : [selection.spaceId];
  for (const id of ids) requireSelected(resources, id, complete, "space-inaccessible");
  const spaces = [];
  for (const id of ids) {
    const { data } = await transport.read({ operation: "confluence-space", cloudId, id }, space, "space-inaccessible");
    if (data.id !== id || (data.status && data.status !== "current")) throw new AtlassianFailure("space-inaccessible");
    spaces.push({ ...data, observation: "space-metadata-visible" as const });
  }
  if (selection.kind === "spaces") return { complete, spaces, page: null };
  const { data: page } = await transport.read({
    operation: "confluence-page", cloudId, id: selection.pageId
  }, pageResponse, "page-inaccessible");
  if (page.id !== selection.pageId || page.spaceId !== selection.spaceId) throw new AtlassianFailure("page-inaccessible");
  return { complete, spaces, page: {
    id: page.id, spaceId: page.spaceId, parentId: page.parentId ?? null, version: page.version.number,
    observation: selection.kind === "page" ? "page-metadata-visible" as const : "tree-root-metadata-visible" as const
  } };
}

export class AtlassianVerification {
  constructor(private readonly send: AtlassianSender, private readonly clock: Clock, private readonly applicationId: string) {}

  private establish(input: unknown, grant: unknown, authority: AtlassianAuthority) {
    const requested = enrollment.safeParse(input);
    const trusted = enrollment.safeParse(authority.enrollment);
    const credential = grantSchema.safeParse(grant);
    if (!requested.success || requested.data.connection.applicationId !== this.applicationId) {
      throw new AtlassianFailure("invalid-configuration");
    }
    const fingerprint = configurationFingerprint(requested.data);
    if (!trusted.success || configurationFingerprint(trusted.data) !== fingerprint) throw new AtlassianFailure("authority-denied");
    if (!credential.success || credential.data.bindingFingerprint !== fingerprint) throw new AtlassianFailure("invalid-credential");
    const { accessToken, expiresAt } = credential.data;
    const transport = new AtlassianTransport(this.send, this.clock, authority, accessToken, expiresAt);
    const { connection, selection, scope } = trusted.data;
    const needsPage = selection.product === "confluence" && selection.selection.kind !== "spaces";
    return { transport, connection, selection, scope, expiresAt, fingerprint, needsPage };
  }

  async discoverSites(input: unknown, grant: unknown, authority: AtlassianAuthority) {
    const { transport, connection, needsPage } = this.establish(input, grant, authority);
    const result = await observeSites(transport, connection, needsPage);
    return transport.finish(atlassianSiteDiscovery, result);
  }

  async verify(input: unknown, grant: unknown, authority: AtlassianAuthority): Promise<AtlassianVerificationResult> {
    const { transport, connection, selection, scope, expiresAt, fingerprint, needsPage } = this.establish(input, grant, authority);
    const discovery = await observeSites(transport, connection, needsPage);
    const site = discovery.sites[0];
    let result;
    if (selection.product === "jira") {
      const { complete, projects } = await observeJira(transport, connection, selection.projectIds);
      result = { product: "jira", projects, coverage: complete ? "complete" : "page-limit" };
    } else {
      const { complete, spaces, page } = await observeConfluence(transport, connection, selection.selection);
      result = { product: "confluence", spaces, page, coverage: complete ? "complete" : "page-limit" };
    }
    return transport.finish(atlassianVerificationResult, {
      ...result, site, scope, identity: connection, observedAt: this.clock.now().getTime(),
      expiresAt, configurationFingerprint: fingerprint
    });
  }
}
