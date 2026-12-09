import { describe, expect, it, vi } from "vitest";
import { jiraTaskCreationOAuthProfile } from "@agentcontext/contracts/atlassian-onboarding";
import { validateMaterial } from "@agentcontext/credential-management";
import {
  atlassianOAuthApplication, authorizationUrl, callbackQuery, exchangeAuthorizationCode, type ExchangeAuthority
} from "./oauth";
import type { AtlassianSender } from "./transport";

const application = atlassianOAuthApplication.parse({
  id: "central", applicationId: "approved-application", clientId: "registered-client", revision: 1,
  redirectUri: "https://agentcontext.example.test/oauth/atlassian",
  profiles: ["jira", "confluence-spaces", "confluence-pages", "confluence-trees-v1", jiraTaskCreationOAuthProfile], clientSecretReference: "protected-client-reference",
  grantRegistryDatabase: "atlassian_fixture_registry"
});
const state = Buffer.alloc(32, 7).toString("base64url"), code = "synthetic-authorization-code";
const clientSecret = "synthetic-confidential-application-secret";
const access = "synthetic-access-token", refresh = "synthetic-refresh-token";
const baseToken = { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 900,
  scope: "read:jira-work read:jira-user" };
const now = 1_800_000_000_000, clock = { now: () => new Date(now) };
const response = (value: unknown = baseToken, status = 200) => Response.json(value, { status });

function boundary() {
  const control = new AbortController(), local = new AbortController();
  const authority = {
    signal: control.signal, deadline: now + 30000, assertCurrent: vi.fn(async () => local.signal),
    track: vi.fn<(work: Promise<unknown>) => void>(), reserve: vi.fn()
  } satisfies ExchangeAuthority;
  return { authority, control, local };
}

describe("Atlassian protected OAuth protocol", () => {
  it.each([
    ["jira", "read:jira-user read:jira-work offline_access"],
    [jiraTaskCreationOAuthProfile, "read:jira-user read:jira-work write:jira-work offline_access"],
    ["confluence-spaces", "read:confluence-user read:space:confluence offline_access"],
    ["confluence-pages", "read:confluence-user read:space:confluence read:page:confluence offline_access"],
    ["confluence-trees-v1", "read:confluence-user read:space:confluence read:page:confluence read:hierarchical-content:confluence offline_access"]
  ] as const)("builds the fixed consent request for %s", (profile, scopes) => {
    const url = new URL(authorizationUrl(application, profile, state));
    expect(url.origin + url.pathname).toBe("https://auth.atlassian.com/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      audience: "api.atlassian.com", client_id: application.clientId, redirect_uri: application.redirectUri,
      response_type: "code", prompt: "consent", scope: scopes, state
    });
    expect(url.href).not.toContain(clientSecret);
  });

  it.each(["http://agentcontext.example.test/oauth", "https://u:p@agentcontext.example.test/oauth",
    "https://agentcontext.example.test/oauth?next=x", "https://agentcontext.example.test/oauth#fragment",
    "https://agentcontext.example.test/a/../oauth"])("rejects untrusted redirect syntax %s", redirectUri => {
    expect(atlassianOAuthApplication.safeParse({ ...application, redirectUri }).success).toBe(false);
  });

  it.each(["", "code=foo", "state=missing", "state=" + state + "&code=a&code=b",
    "state=" + state + "&state=" + state + "&code=a", "state=" + state + "&code=%xx",
    "state=" + state + "&code=a&error=access_denied", "state=" + state + "&code=a&next=forged",
    "state=" + state + "&code=" + "x".repeat(8200)])("denies malformed callback input", value => {
    expect(() => callbackQuery(value)).toThrow("invalid-configuration");
  });

  it("validates success and provider denial callback shapes", () => {
    expect(callbackQuery("state=" + state + "&code=" + code)).toEqual({ state, code });
    expect(callbackQuery("state=" + state + "&error=access_denied&error_description=synthetic")).toMatchObject({
      error: "access_denied", state
    });
  });

  it("tracks and reserves one exact physical exchange and fences the response", async () => {
    const { authority } = boundary();
    const send = vi.fn<AtlassianSender>(async () => response());
    await expect(exchangeAuthorizationCode(send, clock, application, "jira", code, clientSecret, authority)).resolves.toEqual({
      accessToken: access, refreshToken: refresh, expiresAt: now + 900000
    });
    expect(send).toHaveBeenCalledTimes(1);
    const [url, request] = send.mock.calls[0]!;
    expect(url.href).toBe("https://auth.atlassian.com/oauth/token");
    expect(request).toMatchObject({ method: "POST", redirect: "error" });
    expect(JSON.parse(String(request.body))).toEqual({
      grant_type: "authorization_code", client_id: application.clientId, client_secret: clientSecret,
      code, redirect_uri: application.redirectUri
    });
    expect(authority.assertCurrent).toHaveBeenCalledTimes(2);
    expect(authority.reserve).toHaveBeenCalledTimes(1);
    expect(authority.track).toHaveBeenCalledTimes(1);
    expect(authority.track.mock.invocationCallOrder[0]).toBeLessThan(authority.reserve.mock.invocationCallOrder[0]!);
    expect(authority.reserve.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]!);
  });

  it.each([
    ["invalid_grant", "invalid-credential"], ["invalid_client", "invalid-credential"],
    ["unauthorized_client", "invalid-credential"], ["invalid_scope", "insufficient-scope"]
  ])("separates the definitive %s response without leaking provider detail", async (error, expected) => {
    const send = vi.fn<AtlassianSender>(async () => response({ error, error_description: clientSecret }, 400));
    await expect(exchangeAuthorizationCode(send, clock, application, "jira", code, clientSecret, boundary().authority))
      .rejects.toMatchObject({ code: expected, message: expected });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["absent access token", () => response({ ...baseToken, access_token: undefined })],
    ["absent refresh token", () => response({ ...baseToken, refresh_token: undefined })],
    ["invalid expiry", () => response({ ...baseToken, expires_in: 0 })],
    ["expiry overflow", () => response({ ...baseToken, expires_in: Number.MAX_SAFE_INTEGER })],
    ["wrong token type", () => response({ ...baseToken, token_type: "Basic" })],
    ["malformed JSON", () => new Response("synthetic malformed")],
    ["oversized body", () => new Response("x".repeat(65537))],
    ["invalid UTF-8", () => new Response(new Uint8Array([0xc0, 0x80]))],
    ["redirect", () => Response.redirect("https://other.example.test")],
    ["provider failure", () => response({ error: clientSecret }, 503)],
    ["lost response", () => { throw new Error(clientSecret); }]
  ] as const)("keeps %s ambiguous without retry or response disclosure", async (_label, result) => {
    const send = vi.fn<AtlassianSender>(async () => result());
    await expect(exchangeAuthorizationCode(send, clock, application, "jira", code, clientSecret, boundary().authority))
      .rejects.toMatchObject({ code: "unknown-authorization-exchange", message: "unknown-authorization-exchange" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(["read:jira-work", "read:jira-work read:jira-user read:page:confluence",
    "read:jira-work read:jira-user read:jira-user", "read:jira-work,read:jira-user"])("rejects mismatched response scope", async scope => {
    const send = vi.fn<AtlassianSender>(async () => response({ ...baseToken, scope }));
    await expect(exchangeAuthorizationCode(send, clock, application, "jira", code, clientSecret, boundary().authority))
      .rejects.toMatchObject({ code: "insufficient-scope" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "read:jira-user read:jira-work", "read:jira-user read:jira-work write:jira-work write:confluence-content"])(
    "rejects incomplete or unexpected Jira Task creation scopes %s", async scope => {
      const send = vi.fn<AtlassianSender>(async () => response({ ...baseToken, scope }));
      await expect(exchangeAuthorizationCode(send, clock, application, jiraTaskCreationOAuthProfile, code, clientSecret, boundary().authority))
        .rejects.toMatchObject({ code: "insufficient-scope" });
    }
  );

  it("keeps the read profile from accepting a returned write scope", async () => {
    const send = vi.fn<AtlassianSender>(async () => response({ ...baseToken, scope: baseToken.scope + " write:jira-work" }));
    await expect(exchangeAuthorizationCode(send, clock, application, "jira", code, clientSecret, boundary().authority))
      .rejects.toMatchObject({ code: "insufficient-scope" });
  });

  it.each(["track", "reserve"] as const)("does not invoke the sender when authority is withdrawn during %s", async hook => {
    const { authority, local } = boundary();
    authority[hook].mockImplementation(() => local.abort());
    const send = vi.fn<AtlassianSender>(async () => response());
    await expect(exchangeAuthorizationCode(send, clock, application, "jira", code, clientSecret, authority))
      .rejects.toMatchObject({ code: "authority-denied" });
    expect(send).not.toHaveBeenCalled();
    expect(authority.reserve).toHaveBeenCalledTimes(hook === "reserve" ? 1 : 0);
  });

  it("respects the exclusive deadline before any dispatch", async () => {
    const { authority } = boundary();
    const send = vi.fn<AtlassianSender>(async () => response());
    await expect(exchangeAuthorizationCode(send, clock, application, "jira", code, clientSecret, { ...authority, deadline: now }))
      .rejects.toMatchObject({ code: "authority-denied" });
    expect(send).not.toHaveBeenCalled();
    expect(authority.reserve).not.toHaveBeenCalled();
  });

  it("classifies the exclusive physical timeout after one dispatch", async () => {
    let time = now;
    const send = vi.fn<AtlassianSender>(async () => { time += 5000; return response(); });
    await expect(exchangeAuthorizationCode(send, { now: () => new Date(time) }, application, "jira", code, clientSecret,
      boundary().authority)).rejects.toMatchObject({ code: "unknown-authorization-exchange" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("tracks late transport cleanup after cancellation", async () => {
    const { authority, control } = boundary();
    let respond: (value: Response) => void = () => { throw new Error("sender was not called"); };
    let entered: () => void = () => {};
    const invoked = new Promise<void>(resolve => { entered = resolve; });
    const send = vi.fn<AtlassianSender>(() => new Promise(resolve => { respond = resolve; entered(); }));
    const task = exchangeAuthorizationCode(send, clock, application, "jira", code, clientSecret, authority);
    await invoked;
    control.abort();
    await expect(task).rejects.toMatchObject({ code: "unknown-authorization-exchange" });
    respond(response());
    const tracked = authority.track.mock.calls[0]?.[0];
    await expect(tracked).rejects.toMatchObject({ code: "authority-denied" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("preserves both serialized material shapes and denies a mixed version", () => {
    const legacy = { authentication: "atlassian-delegated-oauth", refreshToken: refresh, clientSecret };
    const versioned = { authentication: "atlassian-delegated-oauth", refreshToken: refresh, grantVersion: 2 };
    expect(validateMaterial(legacy)).toEqual(legacy);
    expect(validateMaterial(versioned)).toEqual(versioned);
    expect(() => validateMaterial({ ...versioned, clientSecret })).toThrow("invalid-request");
  });
});
