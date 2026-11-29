import { describe, expect, it, vi } from "vitest";
import { ScriptedModelAdapter } from "@agentcontext/adapters-mock";
import { SyntheticLambdaData } from "@agentcontext/adapters-mock/execution";
import { discloseResponse } from "@agentcontext/transport";
import { fixture, owner, workspace } from "./graph-test-fixture";
import { trace } from "./trace-test-fixture";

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
