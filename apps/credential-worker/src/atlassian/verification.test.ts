import { versionReference } from "@agentcontext/credential-management";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { interpretAtlassianExchange } from "./authentication";
import { AtlassianFailure, AtlassianTransport, confluenceCursor } from "./transport";
import type { AtlassianSender, VerificationAuthority } from "./transport";
import { AtlassianVerification, atlassianEnrollmentFingerprint } from "./verification";
import type { AtlassianVerificationEnrollment } from "./verification";

const now = Date.parse("2026-12-06T10:00:00Z");
const token = "synthetic.verification-token";
const clock = { now: () => new Date(now) };
const cloudId = "test-cloud-1";
const accountId = "7111:opaque-account";
const appId = "synthetic-app";
const projectId = "90071992547409932345";
const spaceId = "separated-space-1";
const pageId = "90071992547409932346";
const jiraScopes = ["read:jira-user", "read:jira-work"];
const confluenceScopes = ["read:confluence-user", "read:space:confluence", "read:page:confluence"];
const jiraProject = { id: projectId, key: "NEWKEY", name: "Same name", projectTypeKey: "software" };
const confluenceSpace = { id: spaceId, key: "NEWKEY", name: "Same name", type: "global", status: "current" };
const jiraIdentity = { accountId, active: true, emailAddress: "synthetic-private@example.invalid" };
const confluenceIdentity = { accountId, type: "known", displayName: "Synthetic private profile" };
const json = (body: unknown) => Response.json(body);
const status = (code: number) => new Response("synthetic raw provider error " + token, { status: code });

function binding(product: "jira" | "confluence", page?: "page" | "page-tree"): AtlassianVerificationEnrollment {
  const scope = { ownership: "workspace", organisationId: "org1", workspaceId: "workspace1",
    connectorId: "connector1", ownerId: "owner1", configurationRevision: 4 } as const;
  const originId = "origin1";
  const authentication = "atlassian-delegated-oauth" as const;
  const credential = versionReference({ ...scope, originId, provider: product, authentication }, "fixture-version", "mongodb");
  const selection: AtlassianVerificationEnrollment["selection"] = product === "jira" ? { product, projectIds: [projectId] }
    : { product, selection: page ? { kind: page, spaceId, pageId } : { kind: "spaces", spaceIds: [spaceId] } };
  return { scope, credential, originId, connection: { product, authentication, accountId, cloudId, applicationId: appId }, selection };
}

function grant(input: unknown) {
  return { bindingFingerprint: atlassianEnrollmentFingerprint(input), accessToken: token, expiresAt: now + 60_000 };
}

function site(id = cloudId, scopes = jiraScopes, url = "https://test-site.atlassian.net") {
  return { id, url, name: "Same name", scopes, avatarUrl: "https://fixture.invalid/private" };
}
const goodSites = () => json([site(cloudId, [...jiraScopes, ...confluenceScopes])]);
const jiraPage = (values = [jiraProject], startAt = 0, isLast = true) => json({
  values, startAt, maxResults: 50, isLast,
  nextPage: "https://test-site.atlassian.net/rest/api/3/project/search?startAt=1"
});
const permission = (allowed = true) => json({ permissions: { BROWSE_PROJECTS: { key: "BROWSE_PROJECTS", havePermission: allowed } } });
const spaces = (results = [confluenceSpace], next?: string) => json({ results, _links: { next } });
const page = (id = pageId, inSpace = spaceId) => json({
  id, spaceId: inSpace, parentId: "parent1", version: { number: 3 }, status: "current", body: "fixture private content"
});

function fixture(product: "jira" | "confluence", replies: Response[], pageSelection?: "page" | "page-tree") {
  const input = binding(product, pageSelection);
  const cancel = new AbortController();
  const fence = new AbortController();
  const send = vi.fn<AtlassianSender>(async () => {
    const response = replies.shift();
    if (!response) throw new Error("unexpected physical request");
    return response;
  });
  const authority = {
    enrollment: structuredClone(input), signal: cancel.signal,
    assertCurrent: vi.fn<VerificationAuthority["assertCurrent"]>(async () => fence.signal),
    beforeDispatch: vi.fn(), trackTransport: vi.fn()
  };
  const adapter = new AtlassianVerification(send, clock, appId);
  const credential = grant(input);
  return { input, credential, send, authority, cancel, fence, adapter,
    verify: () => adapter.verify(input, credential, authority),
    discover: () => adapter.discoverSites(input, credential, authority) };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

function count(f: ReturnType<typeof fixture>, expected: number) {
  expect(f.send).toHaveBeenCalledTimes(expected);
  expect(f.authority.beforeDispatch).toHaveBeenCalledTimes(expected);
  expect(f.authority.trackTransport).toHaveBeenCalledTimes(expected);
}

describe("Atlassian authentication and local scope", () => {
  it("matches the application, exact credential version and safe observation", async () => {
    const f = fixture("jira", [goodSites(), json(jiraIdentity), jiraPage(), permission()]);
    const result = await f.verify();
    expect(result).toMatchObject({ product: "jira", identity: f.input.connection, scope: f.input.scope,
      configurationFingerprint: f.credential.bindingFingerprint, observedAt: now, expiresAt: now + 60_000 });
    expect(JSON.stringify(result)).not.toMatch(/private|token|credentialId|versionId|avatarUrl/u);
    for (const [url, options] of f.send.mock.calls) {
      expect(url.origin).toBe("https://api.atlassian.com");
      expect(options).toMatchObject({ method: "GET", redirect: "error", headers: { authorization: "Bearer " + token } });
      expect(options.body).toBeUndefined();
    }
    count(f, 4);
  });

  it.each([
    ["unsupported strategy", { authentication: "atlassian-integration" }],
    ["unapproved application", { applicationId: "different-app" }],
    ["encoded cloud traversal", { cloudId: "cloud%2f..%2fadmin" }]
  ])("rejects %s before sending", async (_, change) => {
    const f = fixture("jira", []);
    await expect(f.adapter.verify({ ...f.input, connection: { ...f.input.connection, ...change } },
      f.credential, f.authority)).rejects.toMatchObject({ code: "invalid-configuration" });
    count(f, 0);
  });

  it.each(["workspaceId", "organisationId", "ownerId", "connectorId", "configurationRevision"] as const)(
    "independently checks trusted %s",
    async field => {
      const f = fixture("jira", []);
      const scope = { ...f.input.scope, [field]: field === "configurationRevision" ? 5 : "different" };
      const credential = versionReference({ ...scope, authentication: f.input.connection.authentication,
        provider: f.input.connection.product, originId: f.input.originId }, "fixture-version", "mongodb");
      const altered = { ...f.input, scope, credential };
      await expect(f.adapter.verify(altered, grant(altered), f.authority)).rejects.toMatchObject({ code: "authority-denied" });
      count(f, 0);
    }
  );

  it("rejects a token for another exact material version without dispatch", async () => {
    const f = fixture("jira", []);
    const otherVersion = { ...f.input, credential: { ...f.input.credential, versionId: "a".repeat(64) } };
    await expect(f.adapter.verify(f.input, grant(otherVersion), f.authority)).rejects.toMatchObject({ code: "invalid-credential" });
    count(f, 0);
  });

  it("rejects unrelated cloud, product, account and resource scope before dispatch", async () => {
    const f = fixture("jira", []);
    for (const change of [
      { ...f.input, connection: { ...f.input.connection, cloudId: "another-cloud" } },
      { ...f.input, connection: { ...f.input.connection, accountId: "another-account" } },
      { ...f.input, selection: { product: "jira", projectIds: ["another-project"] } },
      binding("confluence")
    ]) {
      await expect(f.adapter.verify(change, grant(change), f.authority)).rejects.toMatchObject({ code: "authority-denied" });
    }
    count(f, 0);
  });

  it.each([
    ["expired at operation start", { expiresAt: now }, "expired-credential"],
    ["invalid expiry", { expiresAt: NaN }, "invalid-credential"],
    ["header injection in credential", { accessToken: "synthetic\r\ninvalid" }, "invalid-credential"]
  ])("rejects %s", async (_, change, code) => {
    const f = fixture("jira", []);
    await expect(f.adapter.verify(f.input, { ...f.credential, ...change }, f.authority)).rejects.toMatchObject({ code });
    count(f, 0);
  });

  it("keeps provider-bound MongoDB and Secrets Manager references distinct", async () => {
    const f = fixture("jira", [goodSites(), json(jiraIdentity), jiraPage(), permission()]);
    const aws = { ...f.input, credential: { ...f.input.credential, store: "secrets-manager" as const } };
    await expect(f.adapter.verify(aws, grant(aws), f.authority)).rejects.toMatchObject({ code: "authority-denied" });
    count(f, 0);
    await expect(f.adapter.verify(aws, grant(aws), { ...f.authority, enrollment: aws })).resolves.toMatchObject({
      product: "jira", configurationFingerprint: atlassianEnrollmentFingerprint(aws)
    });
    count(f, 4);
  });
});

describe("OAuth response fixtures", () => {
  const pair = { access_token: token, refresh_token: "replacement-refresh", expires_in: 3600, token_type: "Bearer" };
  const authorization = { kind: "authorization", offline: true } as const;
  const refresh = { kind: "refresh", previousToken: "old-refresh" } as const;
  const capture = (body: unknown, status = 200) => ({ body, status });

  it("derives expiry from the returned lifetime and rotates refresh material", () => {
    for (const exchange of [authorization, refresh]) {
      expect(interpretAtlassianExchange(exchange, capture(pair), now)).toEqual({
        accessToken: token, refreshToken: pair.refresh_token, expiresAt: now + 3_600_000
      });
    }
    expect(interpretAtlassianExchange({ kind: "authorization", offline: false },
      capture({ ...pair, expires_in: 45, refresh_token: undefined }), now).expiresAt).toBe(now + 45_000);
  });

  it.each([0, -1, "3600", 2.5, Number.MAX_SAFE_INTEGER])("classifies malformed expiry %s as ambiguous", expires_in => {
    expect(() => interpretAtlassianExchange(refresh, capture({ ...pair, expires_in }), now))
      .toThrow(AtlassianFailure);
    expect(() => interpretAtlassianExchange(authorization, capture({ ...pair, expires_in }), now))
      .toThrow("unknown-authorization-exchange");
  });

  it.each([undefined, "", refresh.previousToken])("requires a different replacement refresh token (%s)", refresh_token => {
    expect(() => interpretAtlassianExchange(refresh, capture({ ...pair, refresh_token }), now)).toThrow("unknown-refresh-exchange");
  });

  it("classifies no recorded response, malformed success and unknown rejection without exposing raw material", () => {
    for (const response of [undefined, capture({ error: token }, 500), capture({ secret: token }), capture({}, 400)]) {
      expect(() => interpretAtlassianExchange(refresh, response, now)).toThrow(/^unknown-refresh-exchange$/u);
    }
    expect(() => interpretAtlassianExchange(authorization, capture({ error: "invalid_grant", error_description: token }, 403), now))
      .toThrow(/^invalid-credential$/u);
  });
});

describe("Site discovery and product separation", () => {
  it("verifies the explicit site among multiple authorised sites with the same name", async () => {
    const f = fixture("jira", [json([site("unselected-cloud", jiraScopes, "https://other-site.atlassian.net"),
      site(), site(cloudId, confluenceScopes)])]);
    expect(await f.discover()).toEqual({ sites: [{ cloudId, name: "Same name" }], availableSiteCount: 2 });
    expect(f.send.mock.calls[0]?.[0].href).toBe("https://api.atlassian.com/oauth/token/accessible-resources");
    count(f, 1);
  });

  it.each([
    ["missing site", [], "site-inaccessible"],
    ["wrong cloud ID", [site("wrong")], "site-inaccessible"],
    ["duplicate product row", [site(), site()], "malformed-response"],
    ["conflicting origin for a shared cloud ID", [site(), site(cloudId, confluenceScopes, "https://other.atlassian.net")], "malformed-response"],
    ["unexpected org identity", [{ ...site(), organizationId: "dummy-organisation" }], "malformed-response"],
    ["unapproved URL", [site(cloudId, jiraScopes, "https://test-site.atlassian.net.attacker.invalid")], "malformed-response"],
    ["wrong product", [site(cloudId, confluenceScopes)], "product-inaccessible"],
    ["missing read scope", [site(cloudId, ["read:jira-user", ...confluenceScopes])], "insufficient-scope"]
  ])("fails closed for %s", async (_, payload, code) => {
    const f = fixture("jira", [json(payload)]);
    await expect(f.verify()).rejects.toMatchObject({ code });
    count(f, 1);
  });

  it("does not treat Jira authorisation as Confluence authorisation on a shared site", async () => {
    const f = fixture("confluence", [json([site()])]);
    await expect(f.verify()).rejects.toMatchObject({ code: "product-inaccessible" });
    count(f, 1);
  });
});

describe("Jira project observations", () => {
  it("uses an exact opaque project ID after a key change and issues a project-context permission read", async () => {
    const f = fixture("jira", [goodSites(), json(jiraIdentity),
      jiraPage([{ ...jiraProject, id: "different" }], 0, false), jiraPage([jiraProject], 1), permission()]);
    expect(await f.verify()).toMatchObject({ coverage: "complete", projects: [{ ...jiraProject, observation: "browse-projects" }] });
    expect(f.send.mock.calls[1]?.[0].pathname).toBe("/ex/jira/" + cloudId + "/rest/api/3/myself");
    expect(f.send.mock.calls[3]?.[0].searchParams.get("startAt")).toBe("1");
    expect(f.send.mock.calls[4]?.[0].searchParams.get("projectId")).toBe(projectId);
    expect(f.send.mock.calls[4]?.[0].searchParams.get("permissions")).toBe("BROWSE_PROJECTS");
    count(f, 5);
  });

  it.each([
    ["account mismatch", { ...jiraIdentity, accountId: "wrong" }, "account-mismatch"],
    ["inactive account", { ...jiraIdentity, active: false }, "invalid-credential"]
  ])("rejects %s", async (_, identity, code) => {
    const f = fixture("jira", [goodSites(), json(identity)]);
    await expect(f.verify()).rejects.toMatchObject({ code });
    count(f, 2);
  });

  it.each([
    ["wrong ID", () => jiraPage([{ ...jiraProject, id: "wrong" }]), "project-inaccessible"],
    ["missing", () => jiraPage([]), "project-inaccessible"],
    ["archived", () => json({ startAt: 0, maxResults: 50, isLast: true, values: [{ ...jiraProject, archived: true }] }), "project-inaccessible"],
    ["duplicate ID", () => jiraPage([jiraProject, { ...jiraProject, name: "conflict" }]), "malformed-response"]
  ])("rejects %s projects before probing permission", async (_, response, code) => {
    const f = fixture("jira", [goodSites(), json(jiraIdentity), response()]);
    await expect(f.verify()).rejects.toMatchObject({ code });
    count(f, 3);
  });

  it.each([
    ["product unavailable", () => status(404), false, "product-inaccessible"],
    ["effective permission denied", () => permission(false), true, "permission-unconfirmed"],
    ["revoked at permission probe", () => status(401), true, "invalid-credential"],
    ["permission concealed upstream", () => status(404), true, "permission-unconfirmed"]
  ])("reports %s", async (_, response, reachedPermission, code) => {
    const f = fixture("jira", [goodSites(), ...(reachedPermission ? [json(jiraIdentity), jiraPage()] : []), response()]);
    await expect(f.verify()).rejects.toMatchObject({ code });
    count(f, reachedPermission ? 4 : 2);
  });

  it.each([true, false])("caps discovery at twenty pages (selected found: %s)", async found => {
    const pages = Array.from({ length: 20 }, (_, index) =>
      jiraPage([found && index === 0 ? jiraProject : { ...jiraProject, id: "id" + index }], index, false));
    const f = fixture("jira", [goodSites(), json(jiraIdentity), ...pages, ...(found ? [permission()] : [])]);
    if (found) await expect(f.verify()).resolves.toMatchObject({ coverage: "page-limit" });
    else await expect(f.verify()).rejects.toMatchObject({ code: "pagination-limit" });
    count(f, found ? 23 : 22);
  });
});

describe("Confluence space and page observations", () => {
  it("uses only opaque space ID when the selected space key changes", async () => {
    const f = fixture("confluence", [goodSites(), json(confluenceIdentity),
      spaces([], "/wiki/api/v2/spaces?limit=50&cursor=bmV4dA%3D%3D"),
      spaces([{ ...confluenceSpace, key: "OLDKEY" }]), json(confluenceSpace)]);
    const result = await f.verify();
    expect(result).toMatchObject({ coverage: "complete", page: null, spaces: [{
      ...confluenceSpace, observation: "space-metadata-visible"
    }] });
    expect(f.send.mock.calls[1]?.[0].pathname).toBe("/ex/confluence/" + cloudId + "/wiki/rest/api/user/current");
    expect(f.send.mock.calls[3]?.[0].searchParams.get("cursor")).toBe("bmV4dA==");
    expect(f.send.mock.calls[4]?.[0].pathname).toBe("/ex/confluence/" + cloudId + "/wiki/api/v2/spaces/" + spaceId);
    count(f, 5);
  });

  it.each([
    ["restricted", () => status(403), "space-inaccessible"],
    ["wrong identity", () => json({ ...confluenceSpace, id: "wrong" }), "space-inaccessible"],
    ["access withdrawn during the exact-space probe", () => status(401), "invalid-credential"]
  ])("fails for %s spaces", async (_, probe, code) => {
    const f = fixture("confluence", [goodSites(), json(confluenceIdentity), spaces(), probe()]);
    await expect(f.verify()).rejects.toMatchObject({ code });
    count(f, 4);
  });

  it.each([
    ["missing", () => spaces([]), "space-inaccessible"],
    ["duplicate", () => spaces([confluenceSpace, confluenceSpace]), "malformed-response"],
    ["unavailable product", () => status(404), "product-inaccessible"]
  ])("reports %s space discovery", async (_, discover, code) => {
    const f = fixture("confluence", [goodSites(), json(confluenceIdentity), discover()]);
    await expect(f.verify()).rejects.toMatchObject({ code });
    count(f, 3);
  });

  it("fails on a different account or missing Confluence-specific scope", async () => {
    const different = fixture("confluence", [goodSites(), json({ ...confluenceIdentity, accountId: "different-account" })]);
    await expect(different.verify()).rejects.toMatchObject({ code: "account-mismatch" });
    count(different, 2);
    const missing = fixture("confluence", [json([site(cloudId, ["read:confluence-user", ...jiraScopes])])]);
    await expect(missing.verify()).rejects.toMatchObject({ code: "insufficient-scope" });
    count(missing, 1);
  });

  it.each(["page", "page-tree"] as const)("checks %s metadata without reading descendants or content", async kind => {
    const f = fixture("confluence", [goodSites(), json(confluenceIdentity), spaces(), json(confluenceSpace), page()], kind);
    const result = await f.verify();
    expect(result).toMatchObject({ page: { id: pageId, spaceId, parentId: "parent1", version: 3,
      observation: kind === "page" ? "page-metadata-visible" : "tree-root-metadata-visible" } });
    expect(JSON.stringify(result)).not.toContain("private content");
    expect(f.send.mock.calls[4]?.[0].search).toBe("");
    count(f, 5);
  });

  it.each([
    ["wrong page", () => page("wrong"), "page-inaccessible"],
    ["page in other space", () => page(pageId, "other-space"), "page-inaccessible"],
    ["page restricted", () => status(404), "page-inaccessible"]
  ])("rejects %s", async (_, probe, code) => {
    const f = fixture("confluence", [goodSites(), json(confluenceIdentity), spaces(), json(confluenceSpace), probe()], "page");
    await expect(f.verify()).rejects.toMatchObject({ code });
    count(f, 5);
  });

  it("caps pages, distinguishes incomplete discovery and never follows a repeated cursor", async () => {
    const continuation = (index: number) => "/wiki/api/v2/spaces?cursor=cursor" + index;
    const incomplete = fixture("confluence", [goodSites(), json(confluenceIdentity),
      ...Array.from({ length: 20 }, (_, index) => spaces([], continuation(index)))]);
    await expect(incomplete.verify()).rejects.toMatchObject({ code: "pagination-limit" });
    count(incomplete, 22);
    const repeat = fixture("confluence", [goodSites(), json(confluenceIdentity),
      spaces([], continuation(0)), spaces([], continuation(0))]);
    await expect(repeat.verify()).rejects.toMatchObject({ code: "malformed-response" });
    count(repeat, 4);
  });
});

describe("Transport bounds, accounting and authority", () => {
  it.each([
    "http://api.atlassian.com/ex/confluence/test-cloud-1/wiki/api/v2/spaces?cursor=next",
    "https://bad.invalid/wiki/api/v2/spaces?cursor=next",
    "https://user@api.atlassian.com/ex/confluence/test-cloud-1/wiki/api/v2/spaces?cursor=next",
    "https://api.atlassian.com:443/ex/confluence/test-cloud-1/wiki/api/v2/spaces?cursor=next",
    "/ex/confluence/other-cloud/wiki/api/v2/spaces?cursor=next",
    "/ex/confluence/test-cloud-1/wiki/api/v2/%2e%2e/v2/spaces?cursor=next",
    "/wiki/api/v2/spaces?cursor=next&extra=1",
    "/wiki/api/v2/spaces?cursor=next&cursor=repeat",
    "/wiki/api/v2/spaces?cursor=next#fragment"
  ])("rejects a next link before dispatch (%s)", async link => {
    const f = fixture("confluence", [goodSites(), json(confluenceIdentity), spaces([], link)]);
    await expect(f.verify()).rejects.toMatchObject({ code: "malformed-response" });
    count(f, 3);
  });

  it("accepts a single validated Link cursor and rejects disagreement between pagination channels", () => {
    const url = "/wiki/api/v2/spaces?cursor=next";
    expect(confluenceCursor(cloudId, '<' + url + '>; rel="next"', url)).toBe("next");
    expect(() => confluenceCursor(cloudId, '<' + url + '>; rel="next"', url + "2")).toThrow("malformed-response");
  });

  it("rejects credential echo even inside a normally safe display field", async () => {
    const echoedSite = { ...site(), name: "echo " + token };
    const f = fixture("jira", [json([echoedSite])]);
    await expect(f.discover()).rejects.toMatchObject({ code: "malformed-response", message: "malformed-response" });
    count(f, 1);
  });

  it("rejects a redirect without following or returning its location", async () => {
    const f = fixture("jira", [Response.redirect("https://fixture.invalid/echo?token=" + token)]);
    await expect(f.verify()).rejects.toMatchObject({ code: "malformed-response", message: "malformed-response" });
    count(f, 1);
  });

  it.each([
    ["oversized announced body", () => new Response("[]", { headers: { "Content-Length": String(2 * 1024 * 1024 + 1) } }), "response-limit"],
    ["oversized actual body", () => new Response(new Uint8Array(2 * 1024 * 1024 + 1)), "response-limit"],
    ["invalid UTF-8", () => new Response(Uint8Array.of(0xc3, 0x28)), "malformed-response"],
    ["invalid JSON", () => new Response("["), "malformed-response"]
  ])("rejects %s after exactly one request", async (_, reply, code) => {
    const f = fixture("jira", [reply()]);
    await expect(f.verify()).rejects.toMatchObject({ code });
    count(f, 1);
  });

  it("retries safe reads once with a documented retry header and never before Retry-After", async () => {
    const retry = () => new Response(null, { status: 429, headers: { "Retry-After": "0" } });
    const short = fixture("jira", [retry(), retry(), goodSites()]);
    await expect(short.discover()).rejects.toMatchObject({ code: "rate-limited", retryAt: now });
    count(short, 2);
    const long = fixture("jira", [new Response(null, { status: 503, headers: { "Retry-After": "45" } })]);
    await expect(long.verify()).rejects.toMatchObject({ code: "provider-unavailable", retryAt: now + 45_000 });
    count(long, 1);
  });

  it("normalizes thrown provider errors and unauthorized response bodies to fixed codes", async () => {
    const transportError = fixture("jira", []);
    transportError.send.mockRejectedValueOnce(new Error("synthetic " + token));
    await expect(transportError.verify()).rejects.toMatchObject({ code: "provider-unavailable", message: "provider-unavailable" });
    count(transportError, 1);
    const invalid = fixture("jira", [status(401)]);
    await expect(invalid.verify()).rejects.toMatchObject({ code: "invalid-credential", message: "invalid-credential" });
    count(invalid, 1);
  });

  it("checks current authority before dispatch and again before retry", async () => {
    const denied = fixture("jira", []);
    denied.authority.assertCurrent.mockRejectedValueOnce(new Error("withdrawn"));
    await expect(denied.discover()).rejects.toMatchObject({ code: "authority-denied" });
    count(denied, 0);
    const retry = fixture("jira", [new Response(null, { status: 503, headers: { "Retry-After": "0" } })]);
    retry.authority.assertCurrent.mockResolvedValueOnce(retry.fence.signal).mockRejectedValueOnce(new Error("withdrawn"));
    await expect(retry.discover()).rejects.toMatchObject({ code: "authority-denied" });
    count(retry, 1);
  });

  it("blocks dispatch when registration revokes the authority already observed asynchronously", async () => {
    const f = fixture("jira", [goodSites()]);
    const observed = new AbortController();
    const assertCurrent = vi.fn(async () => observed.signal);
    f.authority.trackTransport.mockImplementation(() => {
      expect(assertCurrent).toHaveBeenCalledTimes(1);
      observed.abort(new Error(token));
    });

    await expect(f.adapter.discoverSites(f.input, f.credential, { ...f.authority, assertCurrent }))
      .rejects.toMatchObject({ code: "authority-denied", message: "authority-denied" });
    expect(f.authority.beforeDispatch).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.authority.trackTransport).toHaveBeenCalledTimes(1);
    await expect(f.authority.trackTransport.mock.calls[0]?.[0]).rejects.toMatchObject({ code: "authority-denied" });
  });

  it("checks the exact operation and registers work before reserving and invoking the sender", async () => {
    const f = fixture("jira", [goodSites(), json(jiraIdentity), jiraPage(), permission()]);
    await expect(f.verify()).resolves.toMatchObject({ product: "jira" });
    expect(f.authority.assertCurrent.mock.calls.map(([operation]) => operation)).toEqual([
      { operation: "sites" },
      { operation: "jira-identity", cloudId },
      { operation: "jira-projects", cloudId, startAt: 0 },
      { operation: "jira-permission", cloudId, id: projectId },
      "disclosure"
    ]);
    for (let index = 0; index < 4; index++) {
      const checked = f.authority.assertCurrent.mock.invocationCallOrder[index]!;
      const tracked = f.authority.trackTransport.mock.invocationCallOrder[index]!;
      const reserved = f.authority.beforeDispatch.mock.invocationCallOrder[index]!;
      const sent = f.send.mock.invocationCallOrder[index]!;
      expect(checked).toBeLessThan(tracked);
      expect(tracked).toBeLessThan(reserved);
      expect(reserved).toBeLessThan(sent);
    }
    count(f, 4);
  });

  it.each(["configuration revision", "credential version"])(
    "denies the prior fence when the exact %s changes during registration",
    async changed => {
      const f = fixture("jira", [goodSites()]);
      f.authority.trackTransport.mockImplementation(() => {
        if (changed === "configuration revision") f.authority.enrollment.scope.configurationRevision++;
        else f.authority.enrollment.credential.versionId = "a".repeat(64);
        f.fence.abort(new Error(token));
      });
      await expect(f.discover()).rejects.toMatchObject({ code: "authority-denied", message: "authority-denied" });
      expect(f.authority.assertCurrent).toHaveBeenCalledTimes(1);
      expect(f.authority.trackTransport).toHaveBeenCalledTimes(1);
      expect(f.authority.beforeDispatch).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["authority withdrawn", "authority-denied"],
    ["credential expired", "expired-credential"],
    ["caller cancelled", "cancelled"],
    ["request deadline reached", "timeout"]
  ])("keeps the reservation but never sends when %s during reservation", async (scenario, code) => {
    const f = fixture("jira", [goodSites()]);
    let time = now;
    const adapter = new AtlassianVerification(f.send, { now: () => new Date(time) }, appId);
    const credential = { ...f.credential, expiresAt: now + (scenario === "credential expired" ? 100 : 60_000) };
    let reserved = 0;
    f.authority.beforeDispatch.mockImplementation(() => {
      reserved++;
      if (scenario === "authority withdrawn") f.fence.abort(new Error(token));
      else if (scenario === "caller cancelled") f.cancel.abort(new Error(token));
      else time += scenario === "credential expired" ? 100 : 5_000;
    });

    await expect(adapter.discoverSites(f.input, credential, f.authority))
      .rejects.toMatchObject({ code, message: code });
    expect(reserved).toBe(1);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.authority.trackTransport).toHaveBeenCalledTimes(1);
    await expect(f.authority.trackTransport.mock.calls[0]?.[0]).rejects.toMatchObject({ code });
  });

  it("requires a valid authority signal even when the asynchronous check resolves", async () => {
    const f = fixture("jira", [goodSites()]);
    // @ts-expect-error Exercise an old caller that resolves without supplying the required fence.
    f.authority.assertCurrent.mockResolvedValueOnce(undefined);
    await expect(f.discover())
      .rejects.toMatchObject({ code: "authority-denied" });
    count(f, 0);
  });

  it.each([
    ["authority withdrawn during retry registration", "authority-denied", 1],
    ["credential expires during retry registration", "expired-credential", 1],
    ["retry reservation refused", "authority-denied", 2]
  ])("sends once when %s", async (scenario, code, reservationCalls) => {
    const f = fixture("jira", [new Response(null, { status: 503, headers: { "Retry-After": "0" } }), goodSites()]);
    let time = now;
    const adapter = new AtlassianVerification(f.send, { now: () => new Date(time) }, appId);
    const credential = { ...f.credential, expiresAt: now + 100 };
    f.authority.trackTransport.mockImplementationOnce(() => {}).mockImplementationOnce(() => {
      if (scenario === "authority withdrawn during retry registration") f.fence.abort(new Error(token));
      if (scenario === "credential expires during retry registration") time += 100;
    });
    let reserved = 0;
    f.authority.beforeDispatch.mockImplementationOnce(() => { reserved++; }).mockImplementationOnce(() => {
      throw new Error(token);
    });

    await expect(adapter.discoverSites(f.input, credential, f.authority))
      .rejects.toMatchObject({ code, message: code });
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.authority.assertCurrent).toHaveBeenCalledTimes(2);
    expect(f.authority.trackTransport).toHaveBeenCalledTimes(2);
    expect(f.authority.beforeDispatch).toHaveBeenCalledTimes(reservationCalls);
    expect(reserved).toBe(1);
    await expect(f.authority.trackTransport.mock.calls[1]?.[0]).rejects.toMatchObject({ code });
  });

  it("withholds evidence when the disclosure fence is revoked before use", async () => {
    const f = fixture("jira", [goodSites()]);
    f.authority.assertCurrent.mockImplementation(async operation => {
      if (operation === "disclosure") queueMicrotask(() => f.fence.abort(new Error(token)));
      return f.fence.signal;
    });
    await expect(f.discover()).rejects.toMatchObject({ code: "authority-denied", message: "authority-denied" });
    count(f, 1);
  });

  it("never sends if the protected caller cannot track physical work", async () => {
    const f = fixture("jira", []);
    f.authority.trackTransport.mockImplementation(() => { throw new Error(token); });
    await expect(f.discover()).rejects.toMatchObject({ code: "authority-denied", message: "authority-denied" });
    expect(f.authority.trackTransport).toHaveBeenCalledTimes(1);
    expect(f.authority.beforeDispatch).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("discards protected results when authority is withdrawn after the final provider read", async () => {
    const f = fixture("jira", [goodSites(), json(jiraIdentity), jiraPage(), permission()]);
    f.authority.assertCurrent.mockImplementation(async () => {
      if (f.send.mock.calls.length === 4) throw new Error("withdrawn");
      return f.fence.signal;
    });
    await expect(f.verify()).rejects.toMatchObject({ code: "authority-denied" });
    count(f, 4);
  });

  it("counts time spent rechecking authority against the physical-request deadline", async () => {
    const f = fixture("jira", []);
    let time = now;
    f.authority.assertCurrent.mockImplementation(async () => {
      time += 5_000;
      return f.fence.signal;
    });
    const transport = new AtlassianTransport(f.send, { now: () => new Date(time) }, f.authority, token, now + 60_000);
    await expect(transport.read({ operation: "sites" }, z.unknown(), "site-inaccessible")).rejects.toMatchObject({ code: "timeout" });
    count(f, 0);
  });

  it("rejects elapsed operation time and malformed operation inputs before any physical call", async () => {
    const f = fixture("jira", []);
    let time = now;
    const transport = new AtlassianTransport(f.send, { now: () => new Date(time) }, f.authority, token, now + 60_000);
    await expect(transport.read({ operation: "sites", url: "https://fixture.invalid/" } as never,
      z.unknown(), "site-inaccessible")).rejects.toMatchObject({ code: "invalid-configuration" });
    time += 30_000;
    await expect(transport.read({ operation: "sites" }, z.unknown(), "site-inaccessible")).rejects.toMatchObject({ code: "timeout" });
    count(f, 0);
  });

  it("cancels the waiter while retaining physical work until a late response is disposed", async () => {
    const f = fixture("jira", []);
    const late = deferred<Response>();
    const dispatched = deferred<void>();
    const disposed = vi.fn();
    f.send.mockImplementationOnce(() => { dispatched.resolve(); return late.promise; });
    const result = f.discover();
    await dispatched.promise;
    const physical = f.authority.trackTransport.mock.calls[0]?.[0] as Promise<unknown>;
    const settled = vi.fn();
    void physical.then(settled, settled);
    f.cancel.abort(new Error(token));
    await expect(result).rejects.toMatchObject({ code: "cancelled", message: "cancelled" });
    expect(settled).not.toHaveBeenCalled();
    const body = new ReadableStream<Uint8Array>({ cancel: disposed });
    late.resolve(new Response(body));
    await expect(physical).rejects.toMatchObject({ code: "cancelled" });
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(settled).toHaveBeenCalledTimes(1);
    count(f, 1);
  });
});
