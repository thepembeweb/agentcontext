import { atlassianOAuthProfile, atlassianScopesByProfile, jiraTaskCreationOAuthProfile, type AtlassianOAuthProfile } from "@agentcontext/contracts/atlassian-onboarding";
import { JiraTaskCreationOperationDto } from "@agentcontext/contracts/jira-write";
import type { AtlassianSender } from "../src/atlassian/transport";

export const browserOAuthCode = "fixture-browser-consent";
export const browserOAuthSecret = "fixture-browser-secret";
export const browserSite = "delivery-cloud";
export const browserProject = { id: "12345678901234567890", key: "CHECKOUT", name: "Checkout delivery" };
export const recoveryProject = { id: "12345678901234567891", key: "STORE", name: "Store operations" };
const space = { id: "space-delivery", key: "DELV", name: "Delivery knowledge", status: "current" };
const root = { id: "page-checkout", spaceId: space.id, parentId: null, title: "Checkout runbook", status: "current",
  version: { number: 4 } };
const pages = [root, ...Array.from({ length: 9 }, (_, index) => ({ ...root, id: "page-checkout-" + (index + 1),
  parentId: root.id, parentType: "page", title: "Checkout procedure " + (index + 1) }))];

export function createAtlassianBrowserProvider(redirectUri: string, observations: { pageProfileExchanges: number },
  recoveryProjectSelected: () => Promise<boolean>): AtlassianSender {
  let sequence = 0, created = 0;
  const refreshTokens = new Map<string, AtlassianOAuthProfile>(), accessTokens = new Map<string, AtlassianOAuthProfile>();
  function issue(profile: AtlassianOAuthProfile) {
    const access = "fixture-browser-access-" + ++sequence, refresh = "fixture-browser-refresh-" + sequence;
    accessTokens.set(access, profile);
    refreshTokens.set(refresh, profile);
    return Response.json({ access_token: access, refresh_token: refresh, expires_in: 3600, token_type: "Bearer",
      scope: [...atlassianScopesByProfile[profile], "offline_access"].join(" ") });
  }

  return async (url, request) => {
    if (url.href === "https://auth.atlassian.com/oauth/token" && request.method === "POST") {
      const body = JSON.parse(String(request.body)) as Record<string, unknown>;
      if (body.client_id !== "fixture-browser-client" || body.client_secret !== browserOAuthSecret) {
        return new Response(null, { status: 401 });
      }
      if (body.grant_type === "authorization_code" && typeof body.code === "string" &&
          body.code.startsWith(browserOAuthCode + "-") && body.redirect_uri === redirectUri) {
        const profile = atlassianOAuthProfile.safeParse(body.code.slice(browserOAuthCode.length + 1));
        if (profile.success) {
          if (profile.data === "confluence-pages" && ++observations.pageProfileExchanges === 1) {
            return new Response(null, { status: 503 });
          }
          return issue(profile.data);
        }
      }
      if (body.grant_type === "refresh_token" && typeof body.refresh_token === "string") {
        const profile = refreshTokens.get(body.refresh_token);
        if (profile && refreshTokens.delete(body.refresh_token)) return issue(profile);
      }
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    if (url.origin !== "https://api.atlassian.com" || !["GET", "POST"].includes(request.method ?? "")) {
      throw new Error("Unexpected deterministic Atlassian request");
    }
    const bearer = new Headers(request.headers).get("authorization");
    const profile = bearer?.startsWith("Bearer ") ? accessTokens.get(bearer.slice(7)) : undefined;
    if (!profile) return new Response(null, { status: 401 });
    if (url.pathname === "/oauth/token/accessible-resources") {
      return Response.json([
        { id: browserSite, name: "Delivery cloud", url: "https://delivery.atlassian.net", scopes: atlassianScopesByProfile[profile === jiraTaskCreationOAuthProfile ? profile : "jira"] },
        { id: browserSite, name: "Delivery cloud", url: "https://delivery.atlassian.net", scopes: atlassianScopesByProfile["confluence-trees-v1"] }
      ]);
    }

    const jira = "/ex/jira/" + browserSite + "/rest/api/3";
    const confluence = "/ex/confluence/" + browserSite + "/wiki";
    const route = url.pathname;
    const canWrite = profile === jiraTaskCreationOAuthProfile;
    const metadata = jira + "/issue/createmeta/" + browserProject.id + "/issuetypes";
    if (request.method === "POST") {
      if (route !== jira + "/issue" || !canWrite) return new Response(null, { status: 403 });
      const fields = JiraTaskCreationOperationDto.shape.body.parse(JSON.parse(String(request.body))).fields;
      if (fields.project.id !== browserProject.id || fields.issuetype.id !== "10001") return new Response(null, { status: 403 });
      const ordinal = ++created;
      if (fields.summary === "Exercise unknown outcome") return new Response(null, { status: 503 });
      const id = String(90000 + ordinal);
      return Response.json({ id, key: "CHECKOUT-" + ordinal, self: "https://delivery.atlassian.net/rest/api/3/issue/" + id }, { status: 201 });
    }
    if (canWrite && route === metadata) return Response.json({ startAt: 0, maxResults: 50, total: 1, isLast: true,
      issueTypes: [{ id: "10001", name: "Task", subtask: false, hierarchyLevel: 0 }] });
    if (canWrite && route === metadata + "/10001") return Response.json({ startAt: 0, maxResults: 50, total: 4, isLast: true,
      fields: Object.entries({ project: "project", issuetype: "issuetype", summary: "string", description: "string" }).map(([fieldId, type]) =>
        ({ fieldId, required: true, schema: { system: fieldId, type }, operations: ["set"] })) });
    if (route === jira + "/myself") {
      return Response.json({ accountId: canWrite ? "fixture-jira-task-owner" : "fixture-jira-owner", active: true });
    }
    if (route === jira + "/project/search") {
      return Response.json({ startAt: 0, maxResults: 50, isLast: true,
        values: profile === "jira" ? [browserProject, recoveryProject] : [browserProject] });
    }
    if (route === jira + "/mypermissions" && url.searchParams.get("projectId") === recoveryProject.id) {
      // Discovery and selection can succeed. A later verification observes the simulated withdrawal.
      return Response.json({ permissions: { BROWSE_PROJECTS: { key: "BROWSE_PROJECTS", havePermission: !await recoveryProjectSelected() } } });
    }
    if (route === jira + "/mypermissions" && url.searchParams.get("projectId") === browserProject.id) {
      return Response.json({ permissions: { BROWSE_PROJECTS: { key: "BROWSE_PROJECTS", havePermission: true },
        ...(url.searchParams.get("permissions")?.includes("CREATE_ISSUES") && { CREATE_ISSUES: { key: "CREATE_ISSUES", havePermission: canWrite } }) } });
    }
    if (route === confluence + "/rest/api/user/current") return Response.json({ accountId: "fixture-confluence-owner", type: "known" });
    if (route === confluence + "/api/v2/spaces") return Response.json({ results: [space] });
    if (route === confluence + "/api/v2/spaces/" + space.id) return Response.json(space);
    const treeRoute = "/api/v2/pages/" + root.id + "/descendants";
    if (route === confluence + treeRoute) {
      const results = pages.slice(1).map(({ id }) => ({ id, type: "page" }));
      if (url.searchParams.get("cursor") === "children-next") return Response.json({ results: results.slice(5) });
      return Response.json({ results: results.slice(0, 5),
        _links: { next: "/wiki" + treeRoute + "?limit=50&cursor=children-next" } });
    }
    const page = pages.find(item => route === confluence + "/api/v2/pages/" + item.id);
    if (!page) return new Response(null, { status: 404 });
    if (!url.searchParams.has("body-format")) return Response.json(page);
    return Response.json({ ...page, body: { atlas_doc_format: { representation: "atlas_doc_format",
      value: JSON.stringify({ type: "doc", version: 1, content: [
        { type: "paragraph", content: [{ type: "text", text: page.title + " requires confirming the checkout recovery checklist." }] }
      ] })
    } } });
  };
}
