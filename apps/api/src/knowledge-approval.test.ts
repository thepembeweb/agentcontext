import { expect, it, vi } from "vitest";
import { demoToolPolicies } from "@agentcontext/demo-runtime";
import type { ModelJsonObject } from "@agentcontext/domain";
import { fixture, latch, owner, workspace } from "./graph-test-fixture";
import { knowledgeDecision } from "./scripted-knowledge";
import { accept, current } from "./approval-test-fixture";

it.each(["search", "exact", "revoked source"] as const)("binds current protected knowledge authority for %s", async test => {
  const entered = latch(), release = latch();
  const target = test === "search" ? "search-published" : "exact-citation";
  let args: ModelJsonObject | undefined;
  const f = await fixture({ question: test === "revoked source" ? "Why was the journal selected?" : "Which service handles checkout order processing?",
    script: knowledgeDecision, barrier: async stage => {
      if (stage === "after-intent" && args) { entered.open(); await release.wait; }
    } });
  const reviewer = { ...owner, principalId: "user-maya" };
  await f.state.workspaces.addMember(owner, workspace, "maya@example.test", "owner");
  const policy = target === "exact-citation" ? demoToolPolicies.reviewCitation : { ...demoToolPolicies.allowSearch, effect: "approval-required" };
  await f.state.toolPolicies.save(owner, workspace, policy, current);
  const select = f.tools.selectResource.bind(f.tools);
  vi.spyOn(f.tools, "selectResource").mockImplementation(async (ctx, tool, input) => {
    if (tool.id === target) args = structuredClone(input);
    return select(ctx, tool, input);
  });
  const process = f.process();
  try {
    await Promise.race([entered.wait, process.then(() => { throw new Error("Expected current knowledge intent"); })]);
    const run = f.runs[0]!, access = await run.graphAccess();
    const intent = (await f.state.executionRepository.toolInvocations.listInvocations(f.scope)).find(row => row.tool.id === target)!;
    const row = await f.state.approvals.request(access, intent.invocationId, args!);
    expect(row.binding.connectorId).toBeNull();
    expect(row.binding.knowledgeScopes).toEqual(f.record.compositionSnapshot.knowledgeScopes);
    expect(row.binding.citation).toEqual(target === "exact-citation" ? args : null);
    const detail = (await f.state.approvals.detail(reviewer, workspace, row.id, current)).data;
    expect(detail.preview).toEqual(target === "exact-citation" ? { operation: "exact-citation@2", citation: args } :
      { operation: "search-published@3", queryDisclosure: "withheld", parameters: { strategy: args!.strategy, topK: args!.topK, rerank: args!.rerank } });
    expect(detail.target).toMatchObject({ workspaces: [...new Set(row.binding.knowledgeScopes.map(s => s.workspaceId))].sort() });
    if (typeof args?.query === "string") expect(JSON.stringify(detail)).not.toContain(args.query);
    const receipt = await run.toolLedger.admitAttempt(intent.invocationId, intent.revision);
    if (receipt.status !== "admitted") throw new Error("Missing current attempt");
    await f.state.approvals.resolve(reviewer, workspace, row.id, accept, current);
    if (test === "revoked source") {
      const prepared = await f.state.approvals.detail(reviewer, workspace, row.id, current);
      const readTrace = () => f.state.executionService.tracePage(owner, workspace, f.record.id, undefined, current);
      const traced = await readTrace();
      const p = row.binding.citation!;
      const doc = await f.state.knowledge.getDocument(reviewer, p.workspaceId, p.documentId);
      if (doc.refinerySource) await f.state.resourceGrants.add(reviewer, p.workspaceId, { subjectType: "user", subjectId: owner.principalId,
        resourceType: "knowledge-source", resourceId: doc.refinerySource.sourceId, actions: ["knowledge:read"], effect: "deny", expiresAt: null });
      else throw new Error("Expected a source-backed citation");
      expect(prepared.current()).toBe(false);
      expect(traced.current()).toBe(false);
      await expect(readTrace()).rejects.toThrow();
      for (const principal of [owner, reviewer]) await expect(f.state.approvals.detail(principal, workspace, row.id, current)).rejects.toThrow();
      await expect(f.state.approvals.consume(await run.graphAccess(), row.id, receipt.receipt, args!)).rejects.toThrow();
    } else {
      const changed = target === "exact-citation" ? { ...args, chunkId: "another-chunk" } : { ...args, query: "changed" };
      await expect(f.state.approvals.consume(access, row.id, receipt.receipt, changed)).rejects.toThrow();
      expect((await f.state.approvals.consume(access, row.id, receipt.receipt, args!)).kind).toBe("recorded");
    }
    expect((await f.state.identity.audit.listByOrganisation(owner.organisationId)).some(e => e.action === "tool:issue" && e.resourceId === target)).toBe(false);
  } finally { release.open(); await process; }
});
