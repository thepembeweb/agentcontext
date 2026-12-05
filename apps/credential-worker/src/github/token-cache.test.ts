import { expect, it, vi } from "vitest";
import { z } from "zod";
import { githubOperationBudget } from "./action";
import { GitHubTokenCache, githubTokenCacheLimits } from "./token-cache";
import { GitHubTransport, type GitHubFetch } from "./transport";
import type { InstallationSession } from "./verification";

const signal = () => new AbortController().signal;
const token = (value: string, validUntil = 3600_000): InstallationSession => ({ kind: "installation",token: value,validUntil });
const limited = { entries: 2,perInstallation: 1,concurrent: 2,marginMs: 60_000 };
function fixture() {
  let now = 0;
  return { cache: new GitHubTokenCache({ now: () => new Date(now) },limited), advance: (ms: number) => { now += ms; } };
}

function acquisition() {
  let resolve!: (value: InstallationSession) => void, reject!: (error: Error) => void, enter!: () => void;
  const result = new Promise<InstallationSession>((done,fail) => { resolve = done; reject = fail; });
  const entered = new Promise<void>(done => { enter = done; });
  return { enter: entered, issue: () => { enter(); return result; }, resolve, reject };
}

it("evicts by installation and capacity, refreshes at the margin and starts empty after replacement",async () => {
  const { cache,advance } = fixture(), issue = vi.fn(async () => token("opaque"));
  await cache.acquire("credential-1","installation-a",signal(),issue);
  await cache.acquire("credential-1","installation-a",signal(),issue);
  expect(issue).toHaveBeenCalledTimes(1);
  await cache.acquire("credential-2","installation-a",signal(),issue);
  await cache.acquire("credential-1","installation-a",signal(),issue);
  expect(issue).toHaveBeenCalledTimes(3);
  await cache.acquire("scope-b","installation-b",signal(),issue);
  await cache.acquire("scope-c","installation-c",signal(),issue);
  await cache.acquire("credential-1","installation-a",signal(),issue);
  expect(issue).toHaveBeenCalledTimes(6);
  advance(3540_000);
  await expect(cache.acquire("credential-1","installation-a",signal(),issue)).rejects.toMatchObject({ code: "invalid-credential" });
  await cache.acquire("credential-1","installation-a",signal(),async () => token("new",7140_000));
  await fixture().cache.acquire("credential-1","installation-a",signal(),issue);
  expect(issue).toHaveBeenCalledTimes(8);
});

it("coalesces identical scope, bounds distinct issuance and detaches cancelled waiters",async () => {
  const { cache } = fixture();
  let complete!: (value: InstallationSession) => void;
  const issue = vi.fn(() => new Promise<InstallationSession>(resolve => { complete = resolve; }));
  const leader = cache.acquire("a","installation",signal(),issue);
  const controller = new AbortController();
  const waiter = cache.acquire("a","installation",controller.signal,issue);
  const parallel = cache.acquire("b","another-installation",signal(),async () => token("different"));
  await expect(cache.acquire("c","installation",signal(),issue)).rejects.toMatchObject({ code: "busy" });
  const cancelled = expect(waiter).rejects.toMatchObject({ name: "AbortError" });
  controller.abort();
  complete(token("same"));
  await cancelled;
  await expect(leader).resolves.toEqual(token("same"));
  await expect(parallel).resolves.toEqual(token("different"));
  expect(issue).toHaveBeenCalledTimes(1);
});

it("cleans failed issuance and discards a cancelled leader's late token",async () => {
  const { cache } = fixture();
  await expect(cache.acquire("a","installation",signal(),async () => { throw Error("fixture"); })).rejects.toThrow("fixture");
  const controller = new AbortController();
  let complete!: (value: InstallationSession) => void;
  let start!: () => void;
  const entered = new Promise<void>(resolve => { start = resolve; });
  const leader = cache.acquire("a","installation",controller.signal,() => new Promise(resolve => {
    complete = resolve;
    start();
  }));
  const waiter = cache.acquire("a","installation",signal(),async () => token("unused"));
  const cancelled = Promise.all([leader,waiter].map(waiting => expect(waiting).rejects.toMatchObject({ name: "AbortError" })));
  await entered;
  controller.abort();
  complete(token("discard"));
  await cancelled;
  await new Promise(resolve => setImmediate(resolve));
  const retry = vi.fn(async () => token("valid"));
  await expect(cache.acquire("a","installation",signal(),retry)).resolves.toEqual(token("valid"));
  expect(retry).toHaveBeenCalledOnce();
});

it("bounds configured process memory and concurrency",() => {
  expect(githubTokenCacheLimits({})).toEqual({ entries: 64,perInstallation: 8,concurrent: 4,marginMs: 60_000 });
  expect(() => githubTokenCacheLimits({ GITHUB_TOKEN_CACHE_ENTRIES: "257" })).toThrow("invalid-configuration");
  expect(() => githubTokenCacheLimits({ GITHUB_TOKEN_CACHE_MARGIN_MS: "1" })).toThrow("invalid-configuration");
});

it("detaches all waiters, protects the successor, and ignores an obsolete success",async () => {
  const { cache } = fixture(), old = acquisition(), fresh = acquisition();
  const leader = cache.acquire("a","installation",signal(),old.issue);
  const waiter = cache.acquire("a","installation",signal(),old.issue);
  await old.enter;
  const discardOld = cache.invalidator("a");
  const denied = Promise.all([leader,waiter].map(waiting => expect(waiting).rejects.toMatchObject({ code: "authority-denied" })));
  cache.invalidate("a");
  await denied;
  const next = cache.acquire("a","installation",signal(),fresh.issue);
  await fresh.enter;
  discardOld();
  fresh.resolve(token("replacement"));
  await expect(next).resolves.toEqual(token("replacement"));
  old.resolve(token("obsolete"));
  await new Promise(resolve => setImmediate(resolve));
  const issue = vi.fn(async () => token("fallback"));
  await expect(cache.acquire("a","installation",signal(),issue)).resolves.toEqual(token("replacement"));
  expect(issue).not.toHaveBeenCalled();
  cache.invalidate("a");
  await expect(cache.acquire("a","installation",signal(),issue)).resolves.toEqual(token("fallback"));
});

it.each(["success","failure"])("settles an obsolete %s without deleting a newer pending acquisition",async outcome => {
  const { cache } = fixture(), old = acquisition(), fresh = acquisition();
  const earlier = cache.acquire("a","installation",signal(),old.issue);
  await old.enter;
  const denied = expect(earlier).rejects.toMatchObject({ code: "authority-denied" });
  cache.invalidate("a");
  await denied;
  const next = cache.acquire("a","installation",signal(),fresh.issue);
  await fresh.enter;
  if (outcome === "success") old.resolve(token("obsolete"));
  else old.reject(Error("obsolete provider failure"));
  await new Promise(resolve => setImmediate(resolve));
  const unexpected = vi.fn(async () => token("wrong flight"));
  const waiter = cache.acquire("a","installation",signal(),unexpected);
  fresh.resolve(token("current"));
  await expect(Promise.all([next,waiter])).resolves.toEqual([token("current"),token("current")]);
  expect(unexpected).not.toHaveBeenCalled();
});

it("accounts for detached acquisitions until they settle across distinct and repeatedly invalidated keys",async () => {
  const { cache } = fixture(), a = acquisition(), b = acquisition();
  const first = cache.acquire("a","same-installation",signal(),a.issue);
  const second = cache.acquire("b","another-installation",signal(),b.issue);
  await Promise.all([a.enter,b.enter]);
  const denied = Promise.all([first,second].map(waiting => expect(waiting).rejects.toMatchObject({ code: "authority-denied" })));
  const issue = vi.fn(async () => token("new"));
  for (let repeat = 0; repeat < 20; repeat++) {
    cache.invalidate("a");
    cache.invalidate("b");
    await expect(cache.acquire("a","same-installation",signal(),issue)).rejects.toMatchObject({ code: "busy" });
  }
  await denied;
  expect(issue).not.toHaveBeenCalled();
  a.resolve(token("obsolete"));
  await new Promise(resolve => setImmediate(resolve));
  await expect(cache.acquire("a","same-installation",signal(),issue)).resolves.toEqual(token("new"));
  b.reject(Error("late failure"));
});

it.each(["late response","late rejection"])("holds a physical POST slot after caller deadline and handles %s",async outcome => {
  const clock = { now: () => new Date(0) };
  const cache = new GitHubTokenCache(clock,{ ...limited,concurrent: 1 });
  const budget = githubOperationBudget(clock,{ deadline: 30 });
  let arrived!: () => void, resolve!: (response: Response) => void, reject!: (error: Error) => void;
  const entered = new Promise<void>(done => { arrived = done; });
  const fetch: GitHubFetch = async () => {
    arrived();
    return new Promise((received,failed) => { resolve = received; reject = failed; });
  };
  const transport = new GitHubTransport(fetch,clock);
  const running = cache.acquire("original","installation",budget.signal,async trackTransport => {
    await transport.request(z.object({}),{
      path: "/app/installations/30/access_tokens",token: "fixture",missing: "installation-inaccessible",
      body: {},unknownIssuance: true
    },{ signal: budget.signal,trackTransport,assertCurrent: async () => {} });
    return token("obsolete");
  });
  const failed = expect(running).rejects.toMatchObject({ code: "unknown-issuance" });
  await entered;
  // Keep the test alive for the unref'd caller timer while the synthetic fetch remains unresolved.
  const deadline = new Promise<void>(done => { setTimeout(done,30); });
  await Promise.all([deadline,failed]);

  const issue = vi.fn(async () => token("current"));
  for (let n=0;n<4;n++) {
    cache.invalidate("original");
    await expect(cache.acquire("other","another-installation",signal(),issue)).rejects.toMatchObject({ code: "busy" });
  }
  const cancel = vi.fn();
  if (outcome === "late response") resolve(new Response(new ReadableStream({ cancel })));
  else reject(Error("simulated physical failure"));
  await new Promise(done => setImmediate(done));
  expect(cancel).toHaveBeenCalledTimes(outcome === "late response" ? 1 : 0);
  await expect(cache.acquire("original","installation",signal(),issue)).resolves.toEqual(token("current"));
  expect(issue).toHaveBeenCalledOnce();
});
