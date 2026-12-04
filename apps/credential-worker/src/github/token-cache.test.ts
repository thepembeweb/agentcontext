import { expect, it, vi } from "vitest";
import { GitHubTokenCache, githubTokenCacheLimits } from "./token-cache";
import type { InstallationSession } from "./verification";

const signal = () => new AbortController().signal;
const token = (value: string, validUntil = 3600_000): InstallationSession => ({ kind: "installation",token: value,validUntil });
const limited = { entries: 2,perInstallation: 1,concurrent: 2,marginMs: 60_000 };
function fixture() {
  let now = 0;
  return { cache: new GitHubTokenCache({ now: () => new Date(now) },limited), advance: (ms: number) => { now += ms; } };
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
  const cancelled = expect(leader).rejects.toMatchObject({ name: "AbortError" });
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
