import { expect, it, vi } from "vitest";
import { ArtifactExactDto } from "@agentcontext/contracts";
import { SyntheticLambdaData } from "@agentcontext/adapters-mock/execution";
import { canonicalJson, sha256 } from "@agentcontext/domain";
import { fixture, latch, owner, workspace } from "./graph-test-fixture";

async function investigation(principal = owner.principalId) {
  const provider = new SyntheticLambdaData();
  const calls = [vi.spyOn(provider,"configuration"), vi.spyOn(provider,"metrics"), vi.spyOn(provider,"logs")];
  const providerCounts = () => calls.map(c => c.mock.calls.length);
  const f = await fixture({ principal, normalEntry: true, lambdaData: provider, investigation: { question: "Why has checkout duration increased?",
    incident: { start: "2025-12-31T23:10:00.000Z", end: "2025-12-31T23:25:00.000Z" },
    baseline: { start: "2025-12-31T22:10:00.000Z", end: "2025-12-31T22:25:00.000Z" } } });
  await f.process();
  const source = { kind: "lambda-investigation" as const, executionId: f.record.id };
  const input = { source, idempotencyKey: "capture", generation: f.state.simulationGeneration };
  const capture = (key = input.idempotencyKey) => f.state.artifacts.capture(f.actor, workspace, { ...input, idempotencyKey: key }, () => true);
  return { ...f, input, capture, providerCounts };
}
it("captures the actual native report once, with exact provenance, without executing or issuing further calls", async () => {
  const f = await investigation();
  const report = await f.state.executionService.getResult(f.actor, workspace, f.record.id);
  const create = vi.spyOn(f.state.executionService, "create"), issue = vi.spyOn(f.state.executionQueue, "enqueue");
  const entries = f.state.traces.page(f.record, 0)!.retainedCounts, before = f.providerCounts();
  expect(before[1]).toBeGreaterThan(0);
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
  expect(f.providerCounts()).toEqual(before);
  const events = (await f.state.identity.audit.listByOrganisation(owner.organisationId)).filter(e => e.resourceId === id);
  expect(events.map(e => e.action).sort()).toEqual(["artifact:create","artifact:duplicate","artifact:duplicate","artifact:version"]);
  expect(events.every(e => e.metadata.correlationId === f.record.id && e.metadata.revisionId === "1")).toBe(true);
  expect(JSON.stringify(events)).not.toContain(exact.content.question);
  await expect(service.archive(f.actor, workspace, id, 2, f.input.generation, () => true)).rejects.toThrow();
  await service.archive(f.actor, workspace, id, 1, f.input.generation, () => true);
  await expect(f.capture()).rejects.toThrow();
  expect((await service.exact(f.actor, workspace, id, 1, () => true)).data.content).toEqual(report);
  const modelCalls = f.requests.length;
  for (const format of ["json", "markdown", "csv"] as const) {
    const download = await service.exportVersion(f.actor, workspace, id, 1, format, f.input.generation, () => true);
    expect(download.current()).toBe(true);
    expect(download.data.text).toContain(exact.version.digest);
    expect(download.data.text).toContain(exact.content.charts[0]!.points[0]!.start);
    expect(download.data.text).toContain(exact.content.citations[0]!.citation.chunkId);
    expect(download.data.text).not.toContain("storageRef");
  }
  expect(f.requests).toHaveLength(modelCalls); expect(f.providerCounts()).toEqual(before);
  expect(f.state.artifactRepository.get(id)?.versions).toHaveLength(1);
  const exports = (await f.state.identity.audit.listByOrganisation(owner.organisationId)).filter(e => e.action === "artifact:export");
  expect(exports.map(e => e.metadata.exportFormat).sort()).toEqual(["csv", "json", "markdown"]);
  const correlation = await sha256(f.actor.requestId);
  expect(exports.every(e => e.resourceId === id && e.metadata.correlationId === correlation && e.metadata.revisionId === "1")).toBe(true);
});
it.each(["reset", "revocation", "audit failure"] as const)("withholds the prepared download on %s before audited disclosure", async fault => {
  const f = await investigation(), s = f.state, id = (await f.capture()).data.artifactId;
  const original = s.identity.commitMonitoringEvents.bind(s.identity);
  const entered = latch(), release = latch();
  vi.spyOn(s.identity,"commitMonitoringEvents").mockImplementationOnce(async (events, apply) => {
    entered.open(); await release.wait;
    if (fault === "audit failure") throw Error("Audit offline");
    return original(events, apply);
  });
  const attempt = s.artifacts.exportVersion(f.actor, workspace, id, 1, "csv", f.input.generation, () => true);
  await entered.wait;
  if (fault === "reset") await f.runtime.reset();
  if (fault === "revocation") await s.resourceGrants.add(owner,workspace,{resourceType:"artifact",resourceId:id,actions:["artifact:read"],
    subjectType:"user",subjectId:f.actor.principalId,effect:"deny",expiresAt:null});
  release.open(); await expect(attempt).rejects.toThrow("Artifact unavailable");
  expect((await s.identity.audit.listByOrganisation(owner.organisationId)).filter(e => e.action === "artifact:export")).toEqual([]);
});
it.each(["storage", "metadata", "pointer", "audit", "acknowledgement"] as const)("recovers a capture interrupted at %s", async fault => {
  const f = await investigation(), s = f.state;
  const rows = () => s.artifactRepository.list({generation:s.simulationGeneration, ownerId:f.actor.principalId,
    workspaceId:workspace, organisationId:f.actor.organisationId});
  const commit = s.identity.commitMonitoringEvents.bind(s.identity);
  const identity = vi.spyOn(s.identity, "commitMonitoringEvents");
  const prepare = s.artifactStorage.prepare.bind(s.artifactStorage);
  if (fault === "storage") vi.spyOn(s.artifactStorage,"prepare").mockResolvedValueOnce(() => "integrity");
  if (fault === "metadata" || fault === "pointer") {
    vi.spyOn(s.artifactStorage,"prepare").mockImplementationOnce(async (ref, text) => {
      const staged = await prepare(ref,text);
      return () => staged(() => { if (fault === "pointer") throw Error("Pointer update interrupted"); return false; });
    });
  }
  if (fault === "audit") identity.mockRejectedValueOnce(Error("Audit unavailable before apply"));
  if (fault === "acknowledgement") identity.mockImplementationOnce(async (events, apply) => {
    expect(await commit(events,apply)).toBe(true);
    throw Error("Lost acknowledgement");
  });
  await expect(f.capture()).rejects.toThrow();
  const committed = fault === "acknowledgement" ? 1 : 0;
  expect(rows()).toHaveLength(committed);
  expect((await s.identity.audit.listByOrganisation(owner.organisationId)).filter(e => e.action === "artifact:version")).toHaveLength(committed);
  const id = (await f.capture()).data.artifactId;
  expect(rows()).toHaveLength(1); expect(s.artifactRepository.get(id)?.versions).toHaveLength(1);
  expect((await s.artifacts.exact(f.actor,workspace,id,1,() => true)).current()).toBe(true);
});

it.each(["after preparation","before metadata"] as const)("withdraws source authority %s", async phase => {
  const f = await investigation(), s = f.state, pause = latch(), release = latch();
  let live = true;
  const original = s.artifactStorage.prepare.bind(s.artifactStorage);
  vi.spyOn(s.artifactStorage,"prepare").mockImplementationOnce(async (ref,text) => {
    const staged = await original(ref,text);
    pause.open(); await release.wait;
    return publish => staged(() => { if (phase === "before metadata") live = false; return publish(); });
  });
  const result = s.artifacts.capture(f.actor,workspace,f.input,() => live);
  await pause.wait;
  if (phase === "after preparation") await s.resourceGrants.add(owner,workspace,{resourceId:f.record.agentProfileId,
    resourceType:"agent",actions:["agent:read"],effect:"deny",subjectType:"user",subjectId:f.actor.principalId,expiresAt:null});
  release.open(); await expect(result).rejects.toThrow();
  expect(s.artifactRepository.list({generation:s.simulationGeneration,ownerId:f.actor.principalId,
    organisationId:f.actor.organisationId,workspaceId:workspace})).toHaveLength(0);
});

it("withholds substituted source data, damaged storage, explicit artifact denies, and withdrawn knowledge", async () => {
  const f = await investigation(), s = f.state, id = (await f.capture()).data.artifactId;
  const read = () => s.artifacts.exact(f.actor,workspace,id,1,() => true);
  const row = s.artifactRepository.get(id)!;
  const changed = structuredClone(row);
  changed.versions[0]!.provenance = { principalId:"another" };
  vi.spyOn(s.artifactRepository,"get").mockReturnValueOnce(changed);
  await expect(read()).rejects.toThrow();
  vi.spyOn(s.artifactStorage,"read").mockResolvedValueOnce({status:"unavailable"}).mockResolvedValueOnce({status:"integrity"});
  await expect(read()).rejects.toThrow(); await expect(read()).rejects.toThrow();
  const download = () => s.artifacts.exportVersion(f.actor,workspace,id,1,"json",f.input.generation,() => true);
  for (const status of ["unavailable","integrity"] as const) {
    vi.mocked(s.artifactStorage.read).mockResolvedValueOnce({ status });
    await expect(download()).rejects.toThrow();
  }
  const original = s.executionRepository.protectedResult.bind(s.executionRepository);
  for (const value of [{bad:"shape"}, {summary:"AC_CANARY_PRIVATE_EVIDENCE"}]) {
    vi.spyOn(s.executionRepository,"protectedResult").mockImplementationOnce(() => value as Record<string,string>);
    await expect(f.capture()).rejects.toThrow();
  }
  const report = ArtifactExactDto.parse((await read()).data);
  if (report.kind !== "lambda-investigation") throw Error();
  vi.spyOn(s.executionRepository,"protectedResult").mockImplementation((scope,guard) => {
    const retained = original(scope,guard);
    return retained && { ...report.content, evidence:report.content.evidence.map(e => ({...e,invocationId:"a".repeat(64)})) };
  });
  await expect(f.capture()).rejects.toThrow();
  vi.mocked(s.executionRepository.protectedResult).mockRestore();
  const held = await read();
  await s.resourceGrants.add(owner,workspace,{ resourceType:"artifact",resourceId:id,actions:["artifact:read"],subjectType:"user",
    subjectId:"user-alex", effect:"allow",expiresAt:null });
  await expect(s.artifacts.exact({...owner,principalId:"user-alex"},workspace,id,1,() => true)).rejects.toThrow();
  const deny = await s.resourceGrants.add(owner,workspace,{ resourceType:"artifact",resourceId:id,actions:["artifact:read"],subjectType:"user",
    subjectId:f.actor.principalId,effect:"deny",expiresAt:null });
  expect(held.current()).toBe(false);
  await expect(download()).rejects.toThrow();
  await expect(f.capture()).rejects.toThrow(); await expect(read()).rejects.toThrow();
  await s.resourceGrants.remove(owner,workspace,deny.id);
  const heldAgain = await read(), citation = report.content.citations[0]!.citation;
  await s.resourceGrants.add({...owner,principalId:"user-maya"},citation.workspaceId,{resourceType:"knowledge-document",resourceId:citation.documentId,
    actions:["knowledge:read"],subjectType:"user",subjectId:owner.principalId,effect:"deny",expiresAt:null});
  expect(heldAgain.current()).toBe(false); await expect(read()).rejects.toThrow();
  expect(s.artifactRepository.get(id)?.versions).toEqual(row.versions);
  await f.runtime.reset(); await expect(read()).rejects.toThrow();
  expect(f.runtime.state.artifactRepository.get(id)).toBeNull();
});

it("rejects an idempotency key reused for a different otherwise eligible execution", async () => {
  const f = await investigation(), s = f.state;
  const first = await f.capture();
  const second = await s.executionService.create(f.actor,workspace,{ agentProfileId:f.record.agentProfileId,
    investigation:{ question:"What is the configuration of checkout?" } });
  await s.executionWorker.processNext();
  const source = { kind:"lambda-investigation" as const,executionId:second.id };
  await expect(s.artifacts.capture(f.actor,workspace,{...f.input,source},() => true)).rejects.toThrow("Artifact changed");
  expect((await s.artifacts.list(f.actor,workspace,undefined,() => true)).data.items.map(a => a.id)).toEqual([first.data.artifactId]);
});

it("keeps an editor's captured report requester-scoped through IAM and source withdrawal", async () => {
  const f = await investigation("user-alex"), { artifactId: id } = (await f.capture()).data;
  const { artifacts, resourceGrants } = f.state;
  const read = () => artifacts.exact(f.actor, workspace, id, 1, () => true);
  const held = await read();
  for (const actor of [owner, { ...f.actor, organisationId: "another" }, { ...f.actor, principalId: "user-sam" }])
    await expect(artifacts.exact(actor, workspace, id, 1, () => true)).rejects.toThrow();
  await expect(artifacts.exact(f.actor, "workspace-checkout", id, 1, () => true)).rejects.toThrow();
  const artDeny = await resourceGrants.add(owner, workspace, { resourceType: "artifact", resourceId: id,
    actions: ["artifact:read"], effect: "deny", subjectId: f.actor.principalId, subjectType: "user", expiresAt: null });
  await expect(read()).rejects.toThrow();
  await resourceGrants.remove(owner,workspace,artDeny.id);
  const deny = await resourceGrants.add(owner, workspace, { resourceType: "agent", resourceId: f.record.agentProfileId,
    actions: ["agent:execute"], effect: "deny", subjectId: f.actor.principalId, subjectType: "user", expiresAt: null });
  expect(held.current()).toBe(false);
  await expect(read()).rejects.toThrow();
  expect((await artifacts.list(f.actor, workspace, undefined, () => true)).data.items).toEqual([]);
  await resourceGrants.remove(owner, workspace, deny.id);
  expect((await read()).current()).toBe(true);
});
