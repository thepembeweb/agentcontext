import { expect, it, vi } from "vitest";
import { ArtifactExactDto } from "@agentcontext/contracts";
import { canonicalJson, sha256 } from "@agentcontext/domain";
import { fixture, owner, workspace } from "./graph-test-fixture";

async function investigation(principal = owner.principalId) {
  const f = await fixture({ principal, normalEntry: true, investigation: { question: "Why has checkout duration increased?",
    incident: { start: "2025-12-31T23:10:00.000Z", end: "2025-12-31T23:25:00.000Z" },
    baseline: { start: "2025-12-31T22:10:00.000Z", end: "2025-12-31T22:25:00.000Z" } } });
  await f.process();
  const source = { kind: "lambda-investigation" as const, executionId: f.record.id };
  const input = { source, idempotencyKey: "capture", generation: f.state.simulationGeneration };
  const capture = (key = input.idempotencyKey) => f.state.artifacts.capture(f.actor, workspace, { ...input, idempotencyKey: key }, () => true);
  return { ...f, input, capture };
}
it("captures the actual native report once, with exact provenance, without executing or issuing further calls", async () => {
  const f = await investigation();
  const report = await f.state.executionService.getResult(f.actor, workspace, f.record.id);
  const create = vi.spyOn(f.state.executionService, "create"), issue = vi.spyOn(f.state.executionQueue, "enqueue");
  const entries = f.state.traces.page(f.record, 0)!.retainedCounts;
  const [first, retry, concurrent] = await Promise.all([f.capture(), f.capture(), f.capture("other")]);
  expect(first.data).toEqual(retry.data); expect(first.data).toEqual(concurrent.data);
  const id = first.data.artifactId, service = f.state.artifacts;
  const exact = ArtifactExactDto.parse((await service.exact(f.actor, workspace, id, 1, () => true)).data);
  expect(exact.kind).toBe("lambda-investigation");
  if (exact.kind !== "lambda-investigation") throw Error();
  expect(exact.content).toEqual(report);
  expect(exact.content.charts).toHaveLength(2);
  expect(exact.provenance.authorities.length).toBeGreaterThan(0);
  expect(exact.provenance.citations[0]?.chunkId).toBe(exact.content.citations[0]?.citation.chunkId);
  expect(exact.provenance.agentProfileVersionId).toBe(f.record.compositionSnapshot.agentProfileVersionId);
  expect(exact.version.digest).toBe(await sha256(canonicalJson(report)));
  expect(exact.version.size).toBe(new TextEncoder().encode(canonicalJson(report)).length);
  expect(f.state.artifactRepository.get(id)?.versions).toHaveLength(1);
  expect((await service.list(f.actor, workspace, undefined, () => true)).data.items).toHaveLength(1);
  expect(f.runs).toHaveLength(1); expect(create).not.toHaveBeenCalled(); expect(issue).not.toHaveBeenCalled();
  expect(f.state.traces.page(f.record, 0)!.retainedCounts).toEqual(entries);
  await expect(service.archive(f.actor, workspace, id, 2, f.input.generation, () => true)).rejects.toThrow();
  await service.archive(f.actor, workspace, id, 1, f.input.generation, () => true);
  await expect(f.capture()).rejects.toThrow();
  expect((await service.exact(f.actor, workspace, id, 1, () => true)).data.content).toEqual(report);
});
it("keeps an editor's captured report requester-scoped through IAM and source withdrawal", async () => {
  const f = await investigation("user-alex"), { artifactId: id } = (await f.capture()).data;
  const { artifacts, resourceGrants } = f.state;
  const read = () => artifacts.exact(f.actor, workspace, id, 1, () => true);
  const held = await read();
  for (const actor of [owner, { ...f.actor, organisationId: "another" }, { ...f.actor, principalId: "user-sam" }])
    await expect(artifacts.exact(actor, workspace, id, 1, () => true)).rejects.toThrow();
  await expect(artifacts.exact(f.actor, "workspace-checkout", id, 1, () => true)).rejects.toThrow();
  const deny = await resourceGrants.add(owner, workspace, { resourceType: "agent", resourceId: f.record.agentProfileId,
    actions: ["agent:execute"], effect: "deny", subjectId: f.actor.principalId, subjectType: "user", expiresAt: null });
  expect(held.current()).toBe(false);
  await expect(read()).rejects.toThrow();
  expect((await artifacts.list(f.actor, workspace, undefined, () => true)).data.items).toEqual([]);
  await resourceGrants.remove(owner, workspace, deny.id);
  expect((await read()).current()).toBe(true);
});
