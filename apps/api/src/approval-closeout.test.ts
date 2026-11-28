import { afterEach, expect, it, vi } from "vitest";
import { ApprovalConsumptionCommittedError } from "@agentcontext/domain";
import { InMemoryApprovals } from "@agentcontext/adapters-mock";
import { ApprovalBindingDto } from "@agentcontext/contracts";
import { accept, approvalFixture, current, manager, requester, ws } from "./approval-test-fixture";
import { latch } from "./graph-test-fixture";

type Fixture = Awaited<ReturnType<typeof approvalFixture>>;
let fixture: Fixture | undefined;
async function open(options?: Parameters<typeof approvalFixture>[0]) {
  return fixture = await approvalFixture(options);
}
afterEach(async () => { await fixture?.finish(); fixture = undefined; vi.restoreAllMocks(); });

function delayWrite(f: Fixture) {
  const entered = latch(), release = latch();
  const commit = f.state.identity.commitManagementEvent.bind(f.state.identity);
  vi.spyOn(f.state.identity, "commitManagementEvent").mockImplementationOnce(async (...args) => {
    entered.open();
    await release.wait;
    return commit(...args);
  });
  return { prepared: entered.wait, release: release.open };
}

it("stamps delayed resolution and consumption at their accepted writes and preserves both times on replay", async () => {
  const f = await open(), row = await f.request();
  const time = (ms: number) => new Date(Date.parse(row.createdAt) + ms).toISOString();
  const resolve = () => f.service.resolve(manager, ws, row.id, accept, current);
  const first = delayWrite(f), resolving = resolve();
  await first.prepared;
  f.advance(8);
  first.release();
  expect((await resolving).data).toMatchObject({ createdAt: time(0), expiresAt: row.expiresAt, revision: 2, resolution: { at: time(8) } });
  const receipt = await f.admit(), witness = vi.fn(() => undefined);
  const consume = () => f.service.consume(f.access, row.id, receipt, f.operation.args, witness);
  const second = delayWrite(f), consuming = consume();
  await second.prepared;
  f.advance(12);
  second.release();
  const use = await consuming;
  expect(use).toEqual({ kind: "recorded", witness: "completed", consumption: { at: time(20), receipt } });
  f.advance(7);
  expect(await consume()).toEqual({ kind: "historical", witness: "not-repeated", consumption: use.consumption });
  expect(witness).toHaveBeenCalledTimes(1);
  expect((await resolve()).data).toMatchObject({ revision: 3, status: "consumed", resolution: { at: time(8), reason: "reviewed" } });
  const events = (await f.state.identity.audit.listByOrganisation(manager.organisationId)).filter(e => e.resourceId === row.id);
  expect(events.map(e => [e.action, e.timestamp]).sort()).toEqual([
    ["approval:approved", time(8)], ["approval:consumed", time(20)], ["approval:pending", time(0)]
  ]);
});

it("keeps the winning decision's time across a conflicting delayed write and clock rollback", async () => {
  const f = await open(), row = await f.request(), held = delayWrite(f);
  const losing = f.service.resolve(manager, ws, row.id, { ...accept, decision: "denied" }, current);
  await held.prepared;
  f.advance(12);
  const winner = (await f.service.resolve(manager, ws, row.id, accept, current)).data;
  const at = new Date(Date.parse(row.createdAt) + 12).toISOString();
  expect(winner.resolution?.at).toBe(at);
  f.advance(-8);
  held.release();
  await expect(losing).rejects.toThrow();
  const use = await f.service.consume(f.access, row.id, await f.admit(), f.operation.args);
  expect(use.consumption.at).toBe(at);
  const events = (await f.state.identity.audit.listByOrganisation(manager.organisationId)).filter(e => e.resourceId === row.id);
  expect(events.filter(e => e.action !== "approval:pending").map(e => [e.action, e.timestamp]).sort())
    .toEqual([["approval:approved", at], ["approval:consumed", at]]);
});

it.each(["resolve", "consume"] as const)("rejects a delayed %s at exclusive expiry without a success audit", async stage => {
  const f = await open({ policy: { approval: { minimumRole: "owner", lifetimeMs: 10 } } }), row = await f.request();
  const resolve = () => f.service.resolve(manager, ws, row.id, accept, current);
  if (stage === "consume") await resolve();
  const receipt = await f.admit(), witness = vi.fn(() => undefined), held = delayWrite(f);
  const work = stage === "resolve" ? resolve() : f.service.consume(f.access, row.id, receipt, f.operation.args, witness);
  await held.prepared;
  f.advance(10);
  held.release();
  await expect(work).rejects.toThrow();
  expect(witness).not.toHaveBeenCalled();
  const detail = (await f.service.detail(manager, ws, row.id, current)).data;
  expect(detail).toMatchObject({ status: "expired", revision: stage === "resolve" ? 1 : 2 });
  const events = (await f.state.identity.audit.listByOrganisation(manager.organisationId)).filter(e => e.resourceId === row.id);
  expect(events.map(e => e.action).sort()).toEqual(stage === "resolve" ? ["approval:pending"] : ["approval:approved", "approval:pending"]);
});

it("rejects substitution of a schema-valid preview under the same immutable argument hash", async () => {
  const f = await open(), row = await f.request();
  const audit = (await f.state.identity.audit.listByOrganisation(manager.organisationId)).find(e => e.resourceId === row.id)!;
  const repo = new InMemoryApprovals(async (event, apply) => apply(event.timestamp));
  expect(await repo.commit(row, 0, audit, current)).toEqual(row);
  const binding = ApprovalBindingDto.parse({ ...row.binding, preview: { operation: "lambda-metrics@1", parameters: { functionName: "checkout", minutes: 1 } } });
  expect(binding.argumentHash).toBe(row.binding.argumentHash);
  expect(await repo.commit({ ...row, binding, revision: 2, status: "approved", resolution: { ...accept, actorId: manager.principalId } },
    1, { ...audit, action: "approval:approved" }, current)).toBe(false);
  expect(repo.list(row.binding.organisationId, ws, row.binding.generation)).toEqual([row]);
});

it.each(["before sentinel", "after sentinel", "after return", "without witness"] as const)(
  "retains original consumption evidence on failure %s", async stage => {
    const f = await open(), row = await f.request(), receipt = await f.admit();
    await f.service.resolve(manager, ws, row.id, accept, current);
    const fault = new Error("injected interruption"), sentinel = vi.fn();
    const witness = vi.fn(() => {
      if (stage === "before sentinel") throw fault;
      sentinel();
      if (stage === "after sentinel") throw fault;
      return undefined;
    });
    if (stage === "after return" || stage === "without witness") {
      const commit = f.state.identity.commitManagementEvent.bind(f.state.identity);
      vi.spyOn(f.state.identity, "commitManagementEvent").mockImplementationOnce(async (...args) => {
        await commit(...args);
        throw fault;
      });
    }
    const failed = await f.service.consume(f.access, row.id, receipt, f.operation.args, stage === "without witness" ? undefined : witness)
      .then(() => { throw new Error("Expected a committed failure"); }, (error: unknown) => error);
    expect(failed).toBeInstanceOf(ApprovalConsumptionCommittedError);
    const replay = await f.service.consume(f.access, row.id, receipt, f.operation.args, witness);
    expect(failed).toMatchObject({ kind: "consumption-committed", approvalId: row.id, revision: 3, cause: fault,
      witness: stage === "without witness" ? "not-requested" : stage === "after return" ? "completed" : "entered", consumption: replay.consumption });
    expect(replay).toMatchObject({ kind: "historical", witness: "not-repeated", consumption: { receipt } });
    expect(witness).toHaveBeenCalledTimes(stage === "without witness" ? 0 : 1);
    expect(sentinel).toHaveBeenCalledTimes(stage === "before sentinel" || stage === "without witness" ? 0 : 1);
    expect((await f.state.identity.audit.listByOrganisation(manager.organisationId)).filter(e => e.resourceId === row.id && e.action === "approval:consumed"))
      .toHaveLength(1);
  });

it("refuses fresh use by a replacement worker with a valid second admission", async () => {
  const f = await open(), row = await f.request(), first = await f.admit();
  await f.service.resolve(manager, ws, row.id, accept, current);
  await f.service.consume(f.access, row.id, first, f.operation.args);
  f.advance(101);
  const next = await f.replace(), access = await next.graphAccess();
  const { occurrence, checkpointId, tool, resource, invocationId } = f.intent;
  const input = { occurrence, checkpointId, tool, arguments: f.operation.args, ...(resource && { resource }) };
  const recovered = await next.toolLedger.recover(input, f.intent.revision + 1);
  expect(recovered).toMatchObject({ status: "decision", decision: "retryable" });
  if (!("record" in recovered)) throw new Error("Expected recoverable read-only attempt");
  const attempt = await next.toolLedger.admitAttempt(invocationId, recovered.record.revision);
  if (attempt.status !== "admitted") throw new Error("Expected replacement admission");
  expect(attempt.receipt.ordinal).toBe(2);
  expect(attempt.receipt.fence.fencingToken).toBeGreaterThan(first.fence.fencingToken);
  const witness = vi.fn(() => undefined);
  await expect(f.service.consume(access, row.id, attempt.receipt, f.operation.args, witness)).rejects.toThrow();
  expect(witness).not.toHaveBeenCalled();
  const events = (await f.state.identity.audit.listByOrganisation(manager.organisationId)).filter(e => e.action === "approval:consumed");
  expect(events.map(e => e.metadata.attemptId)).toEqual([first.attemptId]);
});

it.each(["metrics", "metricsV2", "configuration", "inventory", "logs"] as const)(
  "presents the validated %s parameters with the eligible target and an independent request description", async operation => {
    const f = await open({ operation }), row = await f.request();
    const detail = (await f.service.detail(manager, ws, row.id, current)).data;
    const { tool, args } = f.operation;
    expect(detail.preview).toEqual({ operation: tool.id + "@" + tool.version, parameters: args });
    expect(detail.preview).toEqual(row.binding.preview);
    expect(detail.target).toEqual({ kind: "connector", resource: f.intent.resource, capability: row.binding.capability });
    if (operation === "inventory") expect(row.binding.resource?.members?.length).toBeGreaterThan(0);
    expect(detail.requestDescription.length).toBeGreaterThan(0);
    expect(detail.requestDescription.length).toBeLessThanOrEqual(160);
    const resolved = await f.service.resolve(manager, ws, row.id, accept, current);
    expect(resolved.data.requestDescription).toBe(detail.requestDescription);
    expect(resolved.data.resolution?.reason).toBe("reviewed");
    expect(ApprovalBindingDto.safeParse({ ...row.binding, preview: { ...detail.preview, privateInstructions: "secret" } }).success).toBe(false);
    await f.state.toolPolicies.retire(manager, ws, f.rule.id, 1, current);
    expect((await f.service.detail(requester, ws, row.id, current)).data).toMatchObject({ status: "invalidated", preview: detail.preview });
    await expect(f.service.detail(manager, ws, row.id, current)).rejects.toThrow();
  });

it("withholds a prepared and a fresh preview after the connector share is revoked", async () => {
  const f = await open(), row = await f.request();
  const detail = await f.service.detail(manager, ws, row.id, current);
  const id = row.binding.connectorId!, share = f.state.awsRepository.get(id)!.shares.find(s => s.workspaceId === ws)!;
  await f.state.awsConnectors.share({ ...manager, principalId: "user-olivia" }, id, { status: "revoked", workspaceId: ws, expectedRevision: share.revision });
  expect(detail.current()).toBe(false);
  for (const principal of [manager, requester]) await expect(f.service.detail(principal, ws, row.id, current)).rejects.toThrow();
});
