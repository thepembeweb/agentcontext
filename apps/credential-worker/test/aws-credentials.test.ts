import { expect,it,vi } from "vitest";
import { AwsCredentialAction,configurationPolicy } from "../src/aws-credentials";
import { AwsSessionCache } from "../src/aws-session-cache";
import type { SessionKeys } from "../src/aws-verification";
import { deferred } from "./deferred";

const target = { region: "af-south-1",providerResourceId: "arn:aws:lambda:af-south-1:123456789012:function:checkout",
  capability: "lambda:configuration" } as const;
const keys = (time: number) => ({ accessKeyId: "fixture",secretAccessKey: "private-fixture",sessionToken: "token-fixture",
  expiration: new Date(time+900_000) });
const signal = () => new AbortController().signal;

it("pins one read action to an exact Cape Town function, rejects broader targets and rejects caller policies",() => {
  const policy = JSON.parse(configurationPolicy("123456789012",target));
  expect(policy.Statement[0]).toEqual({ Effect: "Allow",Action: "lambda:GetFunctionConfiguration",Resource: target.providerResourceId,
    Condition: { StringEquals: { "aws:RequestedRegion": target.region } } });
  expect(policy.Statement[1].NotAction).toEqual(["lambda:GetFunctionConfiguration","sts:GetCallerIdentity"]);
  expect(policy.Statement[2].NotResource).toBe(target.providerResourceId);
  expect(() => configurationPolicy("000000000000",target)).toThrow("access-denied");
  expect(() => configurationPolicy("123456789012",{ ...target,region: "us-east-1" })).toThrow("access-denied");
  expect(() => configurationPolicy("123456789012",{ ...target,providerResourceId: target.providerResourceId+"*" })).toThrow("access-denied");
  expect(AwsCredentialAction.shape.target.safeParse({ ...target,policy: {} }).success).toBe(false);
  expect(AwsCredentialAction.shape.target.safeParse({ ...target,capability: "cloudwatch:metrics" }).success).toBe(false);
  expect(AwsCredentialAction.shape.target.safeParse({ ...target,region: "us-gov-east-1" }).success).toBe(false);
});

it("coalesces identical acquisitions, keeps waiter cancellation local and refreshes at the exclusive safety boundary",async () => {
  let time = 1_000_000;
  const cache = new AwsSessionCache({ now: () => new Date(time) });
  const source = deferred<SessionKeys>();
  const acquire = vi.fn(() => source.promise);
  const leader = cache.get("scope","installation",signal(),acquire);
  const cancel = new AbortController();
  const waiter = cache.get("scope","installation",cancel.signal,acquire);
  const third = cache.get("scope","installation",signal(),acquire);
  const cancelled = expect(waiter).rejects.toThrow();
  cancel.abort();
  await cancelled;
  const admitted = keys(time);
  source.resolve(admitted);
  await expect(leader).resolves.toBe(admitted);
  await expect(third).resolves.toBe(admitted);
  expect(acquire).toHaveBeenCalledTimes(1);
  expect(await cache.get("scope","installation",signal(),acquire)).toBe(admitted);
  time = admitted.expiration.getTime()-60_000;
  const refresh = vi.fn(async () => keys(time));
  await expect(cache.get("scope","installation",signal(),refresh)).resolves.toEqual(keys(time));
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("detaches invalidated flights, fences late results, and ignores cleanup or cancellation from obsolete leaders",async () => {
  const cache = new AwsSessionCache({ now: () => new Date(0) });
  const leader = new AbortController(), old = deferred<SessionKeys>();
  const original = cache.get("scope","one",leader.signal,() => old.promise);
  const other = cache.get("scope","one",signal(),() => old.promise);
  await Promise.resolve();
  const denied = Promise.all([expect(original).rejects.toThrow("access-denied"),expect(other).rejects.toThrow("access-denied")]);
  cache.invalidate("scope");
  await denied;
  const replacement = deferred<SessionKeys>();
  const pending = cache.get("scope","one",signal(),() => replacement.promise);
  leader.abort();
  const fresh = keys(2000);
  replacement.resolve(fresh);
  expect(await pending).toBe(fresh);
  old.resolve(keys(0));
  await Promise.resolve();
  expect(await cache.get("scope","one",signal(),async () => keys(1000))).toBe(fresh);
});

it("keeps cancelled and detached provider requests counted until they physically settle",async () => {
  const cache = new AwsSessionCache({ now: () => new Date(0) });
  const stale = Array.from({ length: 4 },() => deferred<SessionKeys>());
  const cancelled = new AbortController();
  for (const [index,flight] of stale.entries()) {
    const acquisition = cache.get("scope","one",index === 0 ? cancelled.signal : signal(),() => flight.promise);
    const denied = expect(acquisition).rejects.toThrow();
    await Promise.resolve();
    if (index === 0) cancelled.abort();
    cache.invalidate("scope");
    await denied;
  }
  expect(() => cache.get("scope","one",signal(),async () => keys(0))).toThrow("throttled");
  for (const flight of stale) flight.reject(Error("late provider failure"));
  await new Promise<void>(resolve => setImmediate(resolve));
  await expect(cache.get("scope","one",signal(),async () => keys(0))).resolves.toEqual(keys(0));
});

it("bounds coalesced waiters independently of the physical acquisition limit",async () => {
  const cache = new AwsSessionCache({ now: () => new Date(0) });
  const held = deferred<SessionKeys>();
  const acquire = vi.fn(() => held.promise), controller = new AbortController();
  const waiters = Array.from({ length: 16 },(_,index) => cache.get("scope","one",index === 1 ? controller.signal : signal(),acquire));
  expect(() => cache.get("scope","one",signal(),acquire)).toThrow("throttled");
  const stopped = expect(waiters[1]).rejects.toThrow();
  controller.abort();
  await stopped;
  const replacement = cache.get("scope","one",signal(),acquire);
  held.resolve(keys(0));
  await expect(replacement).resolves.toEqual(keys(0));
  expect((await Promise.allSettled(waiters)).filter(result => result.status === "fulfilled")).toHaveLength(15);
  expect(acquire).toHaveBeenCalledOnce();
});

it("evicts the least recently used entry at both installation and global capacity",async () => {
  const cache = new AwsSessionCache({ now: () => new Date(0) });
  const acquire = vi.fn(async () => keys(0));
  for (let index = 0; index < 9; index++) await cache.get("one"+index,"one",signal(),acquire);
  await cache.get("one0","one",signal(),acquire);
  expect(acquire).toHaveBeenCalledTimes(10);
  const shared = new AwsSessionCache({ now: () => new Date(0) });
  for (let index = 0; index < 65; index++) await shared.get("key"+index,"installation"+index,signal(),acquire);
  await shared.get("key0","installation0",signal(),acquire);
  expect(acquire).toHaveBeenCalledTimes(76);
});
