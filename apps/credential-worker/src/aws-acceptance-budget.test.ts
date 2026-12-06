import { mkdtemp, readdir, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { claimAcceptanceBudget, sealProviderCanary, verifyProviderCanary } from "./aws-acceptance-budget";
import type { AcceptanceAuthorization } from "./aws-acceptance-plan";

const authorization: AcceptanceAuthorization = {
  campaignId: "campaign",deploymentId: "deployment",deploymentDigest: "1".repeat(64),scopeDigest: "2".repeat(64),
  allocationDigest: "3".repeat(64),approvalId: "approval",runId: "run",phase: "runtime",category: "read-only",
  maximumProviderRequests: 2,maximumDurationSeconds: 100,operator: "operator",reference: "ticket",approvedAt: 100,expiresAt: 500
};
const directories: string[] = [];
async function ledger() {
  const p = await realpath(await mkdtemp(join(tmpdir(),"m68e-ledger-")));
  directories.push(p);
  return p;
}
afterEach(async () => {
  for (const p of directories.splice(0)) await rm(p,{ recursive: true,force: true });
});

it("atomically consumes one allocation and rejects restart, changed run and modified campaign",async () => {
  const root = await ledger(), clock = { now: () => new Date(200) };
  const start = (grant = authorization) => claimAcceptanceBudget(grant,clock,() => true,root);
  const results = await Promise.allSettled([start(),start()]);
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  const filenames = await readdir(root), claim = filenames.find(name => name.endsWith(".claim"))!;
  expect(filenames).toHaveLength(2);
  expect(JSON.parse(await readFile(join(root,claim),"utf8"))).toMatchObject({ runId: "run",approvalId: "approval",maximumProviderRequests: 2 });
  await expect(start()).rejects.toThrow();
  await expect(start({ ...authorization,runId: "alternate" })).rejects.toThrow();
  await expect(start({ ...authorization,approvalId: "new-approval",allocationDigest: "a".repeat(64) })).rejects.toThrow();
  expect(await readdir(root)).toEqual(filenames);
});

it("counts a lost provider response and enforces the remaining allocation, withdrawal and exclusive expiry",async () => {
  const root = await ledger();
  let now = 200, current = true;
  const clock = { now: () => new Date(now) };
  const budget = await claimAcceptanceBudget(authorization,clock,() => current,root);
  async function dispatch() {
    budget.reserve();
    throw new Error("response lost");
  }
  await expect(dispatch()).rejects.toThrow("response lost");
  current = false;
  expect(() => budget.reserve()).toThrow();
  current = true;
  const reservations = await Promise.allSettled(Array.from({ length: 6 },async () => budget.reserve()));
  expect(reservations.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1);
  expect(budget.requests).toBe(2);
  now = authorization.expiresAt;
  await expect(claimAcceptanceBudget({ ...authorization,approvalId: "another" },clock,() => true,root)).rejects.toThrow();
  expect(() => budget.reserve()).toThrow();
});

it("requires the protected ledger and records completed provider verification independently of the claim",async () => {
  const root = await ledger(), grant = { ...authorization,phase: "provider" as const };
  const clock = { now: () => new Date(250) };
  await expect(claimAcceptanceBudget(grant,clock,() => true,"relative")).rejects.toThrow();
  const redirect = join(root,"redirect");
  await symlink(root,redirect,process.platform === "win32" ? "junction" : "dir");
  await expect(claimAcceptanceBudget(grant,clock,() => true,redirect)).rejects.toThrow();
  await claimAcceptanceBudget(grant,clock,() => true,root);
  await expect(verifyProviderCanary(grant,root)).rejects.toThrow();
  await sealProviderCanary(grant,grant.scopeDigest,root);
  await expect(verifyProviderCanary(grant,root)).resolves.toBeUndefined();
  await expect(verifyProviderCanary({ ...grant,runId: "changed" },root)).rejects.toThrow();
});
