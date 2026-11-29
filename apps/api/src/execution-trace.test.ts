import { describe, expect, it, vi } from "vitest";
import { ScriptedModelAdapter } from "@agentcontext/adapters-mock";
import { demoToolPolicies } from "@agentcontext/demo-runtime";
import { traceLimits } from "@agentcontext/domain/execution";
import { InMemoryToolResults, SyntheticLambdaData } from "@agentcontext/adapters-mock/execution";
import { discloseResponse } from "@agentcontext/transport";
import { fixture, owner, workspace } from "./graph-test-fixture";
import { trace } from "./trace-test-fixture";
import { golden, required, search } from "./agent-evaluation-fixture";

const question = "Which service handles checkout order processing?";
describe("native execution observations", () => {
  it.each(["investigation", "knowledge"] as const)("correlates the actual %s trajectory", async kind => {
    const model = vi.spyOn(ScriptedModelAdapter.prototype, "invoke");
    try {
      const f = await fixture({ normalEntry: true, ...(kind === "knowledge" ? { question } :
        { investigation: { question: "Why has checkout duration increased?", incident: { start: "2025-12-31T23:10:00.000Z", end: "2025-12-31T23:25:00.000Z" } },
          lambdaData: new SyntheticLambdaData() }) });
      await f.process();
      const page = await trace(f), details = page.events.map(e => e.detail);
      expect({ counts: page.retainedCounts, budget: page.budget.tokens.consumed }).toEqual(
        kind === "knowledge" ? { counts: { modelCalls: 3, modelEntries: 3, invocations: 2, providerEntries: 0 }, budget: 30 } :
          { counts: { modelCalls: 4, modelEntries: 4, invocations: 6, providerEntries: 5 }, budget: 40 });
      expect(page.status).toBe("succeeded");
      expect(page.completeness).toBe("retained");
      expect(page.retainedCounts.modelEntries).toBe(model.mock.calls.length);
      expect(page.retainedCounts.modelEntries).toBeGreaterThan(0);
      expect(page.budget).toEqual((await f.inspect())!.budget);
      const ledger = await f.state.executionRepository.toolInvocations.listInvocations(f.scope);
      expect(page.retainedCounts.invocations).toBe(ledger.length);
      expect(page.retainedCounts.providerEntries).toBe(ledger.filter(r => r.connectorId).length);
      for (const row of ledger) {
        expect(details).toContainEqual(expect.objectContaining({ kind: "invocation", invocationId: row.invocationId, tool: row.tool, modelCallId: row.proposal!.modelCallId }));
        expect(details).toContainEqual(expect.objectContaining({ kind: "checkpoint", checkpointId: row.checkpointId }));
        expect(details).toContainEqual(expect.objectContaining({ kind: "gateway", stage: "published", attemptId: row.attempts[0]!.attemptId }));
      }
      expect(page.events.map(e => e.sequence)).toEqual(page.events.map((_, i) => i + 1));
      expect(JSON.stringify(page)).not.toContain(question);
      expect(JSON.stringify(page)).not.toContain("pooled p95");
      expect(JSON.stringify(page)).not.toContain("Order Worker handles");
    } finally { model.mockRestore(); }
  });

  it("rechecks scope and current permissions at final disclosure", async () => {
    const f = await fixture({ question, normalEntry: true });
    await f.process();
    const read = (actor = owner, ws = workspace, after?: string) => f.state.executionService.tracePage(actor, ws, f.record.id, after, () => true);
    const prepared = await read();
    for (const principalId of ["user-maya","user-olivia"]) await expect(read({ ...owner, principalId })).rejects.toThrow();
    await expect(read({ ...owner, organisationId: "other" })).rejects.toThrow();
    await expect(read(owner, "workspace-other")).rejects.toThrow();
    await expect(read(owner, workspace, "wrong/1")).rejects.toThrow();
    await f.state.resourceGrants.add(owner, workspace, { resourceId: f.record.agentProfileId, resourceType: "agent", subjectType: "user",
      subjectId: owner.principalId, effect: "deny", actions: ["agent:execute"], expiresAt: null });
    expect(discloseResponse({ status: 200, body: prepared.data, disclosureCurrent: prepared.current }, "trace-read").status).toBe(404);
    await expect(read()).rejects.toThrow();
    await f.runtime.reset();
    expect(f.state.traces.page(f.record, 0)).toBeNull();
  });
});

const current = () => true;
const start = () => fixture({ question, normalEntry: true });
type Env = Awaited<ReturnType<typeof start>>;
const capture = (f: Env) => f.state.executionService.captureTrajectory(f.actor, workspace, f.record.id, current);
const readPage = (f: Env) => f.state.executionService.tracePage(f.actor, workspace, f.record.id, undefined, current);

function appendDeliveries(f: Env, count: number) {
  for (let i = 0; i < count; i++) f.state.traces.record(f.record, "diagnostic",
    { kind: "delivery", attempt: i + 1, deliveryId: "fixture-delivery", workerId: "fixture-worker" });
}

it.each([true, false])("rechecks later tool denial with successful protected publication=%s", async success => {
  const f = await start();
  const store = !success && vi.spyOn(InMemoryToolResults.prototype, "put").mockImplementationOnce(() => { throw Error("unavailable"); });
  try { await f.process(); } finally { if (store) store.mockRestore(); }
  const original = await f.inspect();
  expect(original?.status).toBe(success ? "succeeded" : "failed");
  if (!success) await expect(f.state.executionService.getResult(f.actor, workspace, f.record.id)).rejects.toThrow();
  const page = await readPage(f), snapshot = await capture(f), disclose = await snapshot.read();
  // The authority dependency belongs to the original ledger, independent of retained events and result publication.
  appendDeliveries(f, traceLimits.events);
  const deny = demoToolPolicies.denySearch;
  const { data: rule } = await f.state.toolPolicies.save(owner, workspace, deny, current);
  expect(page.current()).toBe(false);
  expect(disclose).toThrow();
  await expect(readPage(f)).rejects.toThrow();
  await expect(capture(f)).rejects.toThrow();
  expect((await f.state.executionService.history(f.actor, workspace)).runs[0]?.status).toBe(original?.status);
  await f.state.toolPolicies.save(owner, workspace, { ...deny, status: "disabled" }, current, { id: rule.id, expectedRevision: rule.revision });
  expect((await readPage(f)).data.completeness).toBe("truncated");
  expect(await f.inspect()).toEqual(original);
  expect(f.state.traces.page(f.record, 0)?.head).toBe(page.data.head + traceLimits.events);
});

it("keeps a historical denial diagnosable in the requester's bounded run summary", async () => {
  const f = await start();
  await f.state.toolPolicies.save(owner, workspace, demoToolPolicies.denySearch, current);
  await f.process();
  const history = await f.state.executionService.historyDisclosure(owner, workspace, undefined, current);
  const summary = history.data.runs.find(row => row.id === f.record.id);
  expect(summary).toMatchObject({ status: "failed", failureCode: "TOOL_POLICY_DENIED" });
  expect(summary).not.toHaveProperty("events");
  await expect(readPage(f)).rejects.toThrow();
  const foreign = await f.state.executionService.history({ ...owner, principalId: "user-maya" }, workspace).catch(() => ({ runs: [] }));
  expect(foreign.runs).toHaveLength(0);
  await f.state.resourceGrants.add(owner, workspace, { resourceId: f.record.agentProfileId, resourceType: "agent",
    subjectType: "user", subjectId: owner.principalId, effect: "deny", actions: ["agent:read"], expiresAt: null });
  expect(history.current()).toBe(false);
});

it("pins the original head, execution, accounting and receipt evidence over a multi-page read", async () => {
  const f = await start();
  appendDeliveries(f, traceLimits.page + 4);
  const snap = await capture(f), first = (await snap.read())();
  const original = await f.inspect();
  expect(first.header).toMatchObject({ status: "queued", revision: original!.revision, budget: original!.budget, ledger: { complete: true, entries: [] } });
  await f.process();
  const second = (await snap.read(first.next!))();
  expect(second.header).toEqual(first.header);
  expect(second.events.at(-1)?.sequence).toBe(first.header.head);
  expect(second.next).toBeNull();
  expect((await snap.read(first.next!))()).toEqual(second);
  const newer = await capture(f), latest = (await newer.read())();
  expect(latest.header).toMatchObject({ status: "succeeded", terminalStatus: "succeeded", budget: { tokens: { consumed: 30 } } });
  expect(latest.header.ledger.entries).toHaveLength(2);
  expect(latest.header.head).toBeGreaterThan(first.header.head);
  for (const cursor of [first.next!, latest.header.snapshotId + "/" + (latest.header.head + 1),
    latest.header.snapshotId + "/1", latest.next!.replace(f.record.id, "another-run")]) await expect(newer.read(cursor)).rejects.toThrow();
  const before = await f.inspect();
  const prepared = await newer.read();
  (prepared()).header.ledger.entries.length = 0;
  expect(prepared().header.ledger.entries).toHaveLength(2);
  expect(await f.inspect()).toEqual(before);
  appendDeliveries(f, traceLimits.events);
  await expect(newer.read(latest.next!)).rejects.toThrow("range");
  const truncated = (await (await capture(f)).read())();
  expect(truncated.header).toMatchObject({ completeness: "truncated", retainedCounts: { modelEntries: 0 }, ledger: { complete: true } });
  expect(truncated.header.ledger.entries).toHaveLength(2);
  await f.runtime.reset();
  expect(prepared).toThrow();
  await expect(snap.read(first.next!)).rejects.toThrow();
});

function fillTraceCapacity(f: Env) {
  for (let i = 0; i < traceLimits.executions; i++) {
    f.state.traces.record({ ...f.record, id: "capacity-" + i }, "diagnostic",
      { kind: "delivery", deliveryId: "capacity", workerId: "fixture", attempt: 1 });
  }
}

it("captures unavailable telemetry independently of a committed successful execution", async () => {
  const f = await start();
  fillTraceCapacity(f);
  await f.process();
  const other = await f.state.executionService.create(owner, workspace, { agentProfileId: f.record.agentProfileId, knowledgeQuestion: { question } });
  await f.process();
  const snapshot = await f.state.executionService.captureTrajectory(owner, workspace, other.id, current);
  const page = (await snapshot.read())();
  expect(page).toMatchObject({ events: [], next: null, header: { completeness: "unavailable", available: false, observationLoss: true,
    status: "succeeded", budget: { tokens: { consumed: 30 } }, retainedCounts: { modelEntries: 0 } } });
  expect(page.header.ledger.entries).toHaveLength(2);
  const g = await golden(f, [required("selected", { kind: "selected", tool: search }),
    required("invoked", { kind: "invocations", tool: search, unit: "admitted", min: 1, max: 1 })]);
  const evaluated = (await g.submit("unavailable", other.id)).data;
  expect(evaluated.results.map(r => r.verdict)).toEqual(["indeterminate", "pass"]);
  expect(evaluated.window.completeness).toBe("unavailable");
  await expect(snapshot.read((await (await capture(f)).read())().next!)).rejects.toThrow();
});

it("withholds a surviving connector ledger when recorder capacity prevented original authority capture", async () => {
  const investigation = { question: "Why has checkout Lambda duration increased?" };
  const f = await fixture({ investigation, normalEntry: true });
  fillTraceCapacity(f);
  await f.process();
  const other = await f.state.executionService.create(owner, workspace, { agentProfileId: f.record.agentProfileId, investigation });
  await f.process();
  expect(f.state.traces.page(other, 0)).toMatchObject({ available: false, authorities: [] });
  expect((await f.state.executionRepository.findById(other.id))?.status).toBe("succeeded");
  await expect(f.state.executionService.tracePage(owner, workspace, other.id, undefined, current)).rejects.toThrow();
  await expect(f.state.executionService.captureTrajectory(owner, workspace, other.id, current)).rejects.toThrow();
  expect((await f.state.executionService.history(owner, workspace)).runs.find(r => r.id === other.id)?.status).toBe("succeeded");
});
