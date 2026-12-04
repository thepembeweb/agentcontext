import type { Clock } from "@agentcontext/ports";
import type { z } from "zod";

const origin = "https://api.github.com";
const maximumResponseBytes = 2 * 1024 * 1024;
const timeoutMs = 5_000;

type FailureCode = "invalid-configuration" | "invalid-credential" | "insufficient-permissions" |
  "installation-inaccessible" | "installation-suspended" | "repository-inaccessible" |
  "rate-limited" | "unavailable" | "malformed-response" | "response-limit" |
  "cancelled" | "timeout" | "authority-denied" | "unknown-issuance" | "busy";

export class GitHubFailure extends Error {
  constructor(readonly code: FailureCode, readonly retryAt: number | null = null) {
    super(code);
  }
}

export type GitHubFetch = (url: URL, request: RequestInit) => Promise<Response>;

export interface VerificationAuthority {
  readonly signal: AbortSignal;
  readonly cancellation?: AbortSignal;
  /** Recheck the enrolled actor, tenant and exact operation (including scope) before each request. */
  assertCurrent(): Promise<void>;
}

interface RequestOptions {
  path: string;
  token: string;
  missing: "installation-inaccessible" | "repository-inaccessible" | "invalid-credential";
  query?: Record<string, string>;
  body?: object;
  unknownIssuance?: boolean;
  credentialDeadline?: number;
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) > maximumResponseBytes) throw new GitHubFailure("response-limit");
  const reader = response.body?.getReader();
  if (!reader) throw new GitHubFailure("malformed-response");

  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await interruptible(reader.read(), signal);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximumResponseBytes) throw new GitHubFailure("response-limit");
      chunks.push(value);
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const json = chunks.map(chunk => decoder.decode(chunk, { stream: true })).join("") + decoder.decode();
    return JSON.parse(json) as unknown;
  } catch (error) {
    if (error instanceof GitHubFailure || signal.aborted) throw error;
    throw new GitHubFailure("malformed-response");
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export function interruptible<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function interruption(authority: VerificationAuthority) {
  return new GitHubFailure(authority.cancellation?.aborted ? "cancelled" : "timeout");
}

export async function requireCurrent(authority: VerificationAuthority, signal = authority.signal): Promise<void> {
  if (signal.aborted) throw interruption(authority);
  try { await interruptible(authority.assertCurrent(), signal); }
  catch {
    if (signal.aborted) throw interruption(authority);
    throw new GitHubFailure("authority-denied");
  }
  if (signal.aborted) throw interruption(authority);
}

function retryTime(headers: Headers, now: number): number | null {
  const after = headers.get("retry-after");
  if (after !== null) {
    const time = /^\d+$/u.test(after) ? now + Number(after) * 1000 : Date.parse(after);
    if (Number.isSafeInteger(time) && time >= now) return time;
  }
  const reset = headers.get("x-ratelimit-reset");
  if (headers.get("x-ratelimit-remaining") === "0" && reset !== null && /^\d+$/u.test(reset)) {
    const time = Number(reset) * 1000;
    if (Number.isSafeInteger(time) && time >= now) return time;
  }
  return null;
}

async function providerFailure(response: Response, missing: RequestOptions["missing"], now: number, signal: AbortSignal) {
  const { status, headers } = response;
  const retryAt = retryTime(headers, now);
  if (status === 429 || (status === 403 && (headers.has("retry-after") || headers.get("x-ratelimit-remaining") === "0"))) {
    return new GitHubFailure("rate-limited", retryAt);
  }
  if (status === 403) {
    const payload = await readJson(response, signal).catch(() => null);
    if (payload && typeof payload === "object" && "message" in payload && typeof payload.message === "string" &&
      /rate limit/iu.test(payload.message)) return new GitHubFailure("rate-limited");
    return new GitHubFailure("insufficient-permissions");
  }
  if (status === 401) return new GitHubFailure("invalid-credential");
  if (status === 404) return new GitHubFailure(missing);
  if (status === 422) return new GitHubFailure("insufficient-permissions");
  if (status >= 500) return new GitHubFailure("unavailable", retryAt);
  return new GitHubFailure("malformed-response");
}

export class GitHubTransport {
  constructor(private readonly send: GitHubFetch, private readonly clock: Clock) {}

  async request<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, request: RequestOptions, authority: VerificationAuthority) {
    const url = new URL(request.path, origin);
    if (url.origin !== origin || url.username || url.password || url.search || url.hash) {
      throw new GitHubFailure("invalid-configuration");
    }
    url.search = new URLSearchParams(request.query).toString();
    const signal = AbortSignal.any([authority.signal, AbortSignal.timeout(timeoutMs)]);

    try {
      // Token issuance is deliberately not retried after an ambiguous result.
      for (let attempt = 0; attempt < 2; attempt++) {
        await requireCurrent(authority, signal);

        if (request.credentialDeadline !== undefined && !(this.clock.now().getTime() < request.credentialDeadline)) {
          throw new GitHubFailure("invalid-credential");
        }

        let response: Response;
        let definitive = false;
        try {
          const dispatched = this.send(new URL(url), {
            method: request.body ? "POST" : "GET", redirect: "error", signal,
            headers: {
              "accept": "application/vnd.github+json",
              "authorization": "Bearer " + request.token,
              "x-github-api-version": "2026-03-10",
              ...(request.body && { "content-type": "application/json" })
            },
            ...(request.body && { body: JSON.stringify(request.body) })
          });
          response = await interruptible(dispatched.then(value => {
            if (signal.aborted) void value.body?.cancel().catch(() => {});
            return value;
          }), signal);
        } catch {
          if (request.unknownIssuance) throw new GitHubFailure("unknown-issuance");
          if (!request.body && attempt === 0 && !signal.aborted) continue;
          throw new GitHubFailure("unavailable");
        }

        try {
          if (response.redirected || (response.status >= 300 && response.status < 400)) {
            throw new GitHubFailure("malformed-response");
          }
          if (!response.ok) {
            definitive = response.status < 500;
            if (!request.body && attempt === 0 && [502, 503, 504].includes(response.status) &&
              !response.headers.has("retry-after")) continue;
            throw await providerFailure(response, request.missing, this.clock.now().getTime(), signal);
          }
          const parsed = schema.safeParse(await readJson(response, signal));
          if (!parsed.success) throw new GitHubFailure("malformed-response");
          signal.throwIfAborted();
          return { data: parsed.data, hasNext: /<[^>]+>;\s*rel="next"/u.test(response.headers.get("link") ?? "") };
        } catch (error) {
          if (request.unknownIssuance && !definitive) throw new GitHubFailure("unknown-issuance");
          throw error;
        } finally {
          if (response.body && !response.body.locked) void response.body.cancel().catch(() => {});
        }
      }
      throw new GitHubFailure("unavailable");
    } catch (error) {
      if (error instanceof GitHubFailure && error.code === "unknown-issuance") throw error;
      if (signal.aborted) throw interruption(authority);
      if (error instanceof GitHubFailure) throw error;
      throw new GitHubFailure("unavailable");
    }
  }
}
