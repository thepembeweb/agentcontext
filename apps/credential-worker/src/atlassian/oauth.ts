import { z } from "zod";
import { atlassianOAuthProfile, atlassianOpaqueState, atlassianScopesByProfile, jiraTaskCreationOAuthProfile } from "@agentcontext/contracts/atlassian-onboarding";
import type { AtlassianOAuthProfile } from "@agentcontext/contracts/atlassian-onboarding";
import { atlassianInstant, atlassianOpaqueId } from "@agentcontext/contracts/atlassian-verification";
import { internalId, interruptible } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";
import { atlassianRefreshToken, interpretAtlassianExchange } from "./authentication";
import { AtlassianFailure, readAtlassianJson } from "./transport";
import type { AtlassianSender } from "./transport";

const oauthOrigin = "https://auth.atlassian.com";
const tokenUrl = oauthOrigin + "/oauth/token";
const requestMs = 5000;
const tokenResponseBytes = 65536;
const productScopes = (profile: AtlassianOAuthProfile): readonly string[] => atlassianScopesByProfile[profile];
export const atlassianOAuthApplication = z.object({
  id: internalId, revision: atlassianInstant.positive(), applicationId: atlassianOpaqueId, clientId: atlassianOpaqueId,
  redirectUri: z.string().url().max(1024).refine(value => {
    try {
      const uri = new URL(value);
      return uri.protocol === "https:" && !uri.username && !uri.password && !uri.hash && !uri.search && uri.href === value;
    } catch { return false; }
  }),
  profiles: z.array(atlassianOAuthProfile).min(1).max(atlassianOAuthProfile.options.length).refine(values => new Set(values).size === values.length),
  clientSecretReference: internalId,
  grantRegistryDatabase: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,60}$/u)
}).strict();
export type AtlassianOAuthApplication = z.infer<typeof atlassianOAuthApplication>;

export function authorizationUrl(application: AtlassianOAuthApplication, profile: AtlassianOAuthProfile, state: string) {
  if (!application.profiles.includes(profile)) throw new AtlassianFailure("invalid-configuration");
  const url = new URL("/authorize", oauthOrigin);
  url.search = new URLSearchParams({
    audience: "api.atlassian.com", client_id: application.clientId,
    scope: [...productScopes(profile), "offline_access"].join(" "), redirect_uri: application.redirectUri,
    state: atlassianOpaqueState.parse(state), response_type: "code", prompt: "consent"
  }).toString();
  return url.href;
}

const code = z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/u);
const callback = z.union([
  z.object({ state: atlassianOpaqueState, code }).strict(),
  z.object({ state: atlassianOpaqueState, error: z.literal("access_denied"),
    error_description: z.string().max(512).optional() }).strict()
]);
export type AtlassianCallback = z.infer<typeof callback>;

export function callbackQuery(raw: unknown): AtlassianCallback {
  if (typeof raw !== "string" || !raw.length || raw.length > 8192 ||
    /%(?![0-9a-f]{2})|#/iu.test(raw) ||
    [...raw].some(character => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127)) throw new AtlassianFailure("invalid-configuration");
  try { decodeURIComponent(raw); }
  catch { throw new AtlassianFailure("invalid-configuration"); }
  const entries = new URLSearchParams(raw);
  if ([...entries].length > 3 || [...entries.keys()].some(key => entries.getAll(key).length !== 1)) {
    throw new AtlassianFailure("invalid-configuration");
  }
  const parsed = callback.safeParse(Object.fromEntries(entries));
  if (!parsed.success) throw new AtlassianFailure("invalid-configuration");
  return parsed.data;
}

export interface ExchangeAuthority {
  signal: AbortSignal;
  deadline: number;
  assertCurrent(): Promise<AbortSignal>;
  reserve(): void;
  track(work: Promise<unknown>): void;
}
const oauthScopes = z.string().min(1).max(2048).regex(/^[a-z][a-z0-9:._-]*(?: [a-z][a-z0-9:._-]*)*$/u);
const scopeResponse = z.object({ scope: oauthScopes.optional() });

function requireScope(profile: AtlassianOAuthProfile, body: unknown) {
  const parsed = scopeResponse.safeParse(body);
  if (!parsed.success) throw new AtlassianFailure("insufficient-scope");
  if (parsed.data.scope === undefined) {
    if (profile === jiraTaskCreationOAuthProfile) throw new AtlassianFailure("insufficient-scope");
    return;
  }
  const returned = parsed.data.scope.split(" "), required = productScopes(profile);
  if (new Set(returned).size !== returned.length || required.some(value => !returned.includes(value)) ||
    returned.some(value => value !== "offline_access" && !required.includes(value))) throw new AtlassianFailure("insufficient-scope");
}

type TokenGrant = { kind: "authorization"; value: string } | { kind: "refresh"; value: string };

export function exchangeAuthorizationCode(send: AtlassianSender, clock: Clock, application: AtlassianOAuthApplication,
  profile: AtlassianOAuthProfile, value: string, clientSecret: string, authority: ExchangeAuthority) {
  return tokenExchange(send, clock, application, profile, { kind: "authorization", value }, clientSecret, authority);
}

export function refreshAtlassianGrant(send: AtlassianSender, clock: Clock, application: AtlassianOAuthApplication,
  profile: AtlassianOAuthProfile, value: string, clientSecret: string, authority: ExchangeAuthority) {
  return tokenExchange(send, clock, application, profile, { kind: "refresh", value }, clientSecret, authority);
}

/** Protected one-claim transport. No default sender and no OAuth request retry. */
async function tokenExchange(send: AtlassianSender, clock: Clock, application: AtlassianOAuthApplication,
  profile: AtlassianOAuthProfile, grant: TokenGrant, clientSecret: string, authority: ExchangeAuthority) {
  const format = grant.kind === "refresh" ? atlassianRefreshToken : code;
  if (!format.safeParse(grant.value).success || !code.safeParse(clientSecret).success || !application.profiles.includes(profile)) {
    throw new AtlassianFailure("invalid-configuration");
  }
  const unknown = grant.kind === "refresh" ? "unknown-refresh-exchange" : "unknown-authorization-exchange";
  const end = Math.min(authority.deadline, clock.now().getTime() + requestMs);
  const timer = AbortSignal.timeout(Math.min(requestMs, Math.max(0, end - clock.now().getTime())));
  const signal = AbortSignal.any([authority.signal, timer]);
  let dispatched = false;
  const check = (fence?: AbortSignal) => {
    if (authority.signal.aborted || fence?.aborted) throw new AtlassianFailure("authority-denied");
    if (signal.aborted || clock.now().getTime() >= end) throw new AtlassianFailure("timeout");
  };
  try {
    check();
    const fence = await interruptible(authority.assertCurrent(), signal);
    if (!(fence instanceof AbortSignal)) throw new AtlassianFailure("authority-denied");
    check(fence);
    const client = { client_id: application.clientId, client_secret: clientSecret };
    const body = JSON.stringify(grant.kind === "authorization" ? {
      grant_type: "authorization_code", ...client, code: grant.value, redirect_uri: application.redirectUri
    } : { grant_type: "refresh_token", ...client, refresh_token: grant.value });
    let tracked = false;
    const physical = Promise.resolve().then(async () => {
      if (!tracked) throw new AtlassianFailure("authority-denied");
      check(fence);
      authority.reserve();
      check(fence);
      dispatched = true;
      const response = await send(new URL(tokenUrl), {
        method: "POST", redirect: "error", signal,
        headers: { accept: "application/json", "content-type": "application/json" }, body
      });
      try {
        check(fence);
        if (response.redirected || (response.url && response.url !== tokenUrl) ||
          (response.status >= 300 && response.status < 400)) throw new AtlassianFailure(unknown);
        if (grant.kind === "refresh" && response.status === 429) throw new AtlassianFailure("rate-limited");
        if (grant.kind === "refresh" && response.status >= 500) throw new AtlassianFailure("provider-unavailable");
        if (![200, 400, 401, 403].includes(response.status)) throw new AtlassianFailure(unknown);
        return { status: response.status, body: await readAtlassianJson(response, signal, tokenResponseBytes) };
      } finally {
        if (response.body && !response.body.locked) await response.body.cancel().catch(() => {});
      }
    });
    void physical.catch(() => {});
    authority.track(physical);
    tracked = true;
    const response = await interruptible(physical, signal);
    check(fence);
    const result = interpretAtlassianExchange(grant.kind === "authorization" ? { kind: "authorization", offline: true }
      : { kind: "refresh", previousToken: grant.value }, response, clock.now().getTime());
    requireScope(profile, response.body);
    if (!result.refreshToken) throw new AtlassianFailure(unknown);
    const publicationFence = await interruptible(authority.assertCurrent(), signal);
    check(publicationFence);
    return { ...result, refreshToken: result.refreshToken };
  } catch (error) {
    if (error instanceof AtlassianFailure &&
      ["invalid-credential", "insufficient-scope", "authority-denied", "invalid-configuration"].includes(error.code)) throw error;
    if (grant.kind === "refresh" && error instanceof AtlassianFailure &&
      ["rate-limited", "provider-unavailable", "timeout", "response-limit", "malformed-response"].includes(error.code)) throw error;
    throw new AtlassianFailure(dispatched ? unknown : "authority-denied");
  }
}
