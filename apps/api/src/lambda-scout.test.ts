import { expect, it, vi } from "vitest";
import { lambdaScoutProfile, lambdaSignal, type LambdaScoutSignal, type ModelJson, type TriggerSchedule } from "@agentcontext/domain";
import { InMemoryToolResults } from "@agentcontext/adapters-mock/execution";
import { current, setupTrigger } from "./trigger-test-fixture";
import { latch, workspace } from "./graph-test-fixture";

async function monitoring(signal: LambdaScoutSignal = "Errors", threshold = 2, handoff = false, resource = "checkout",
  schedule: TriggerSchedule = { kind: "interval", minutes: 15 }, lookbackMinutes = 15, periodSeconds: 60 | 300 | 900 = 60,
  fixture?: Awaited<ReturnType<typeof setupTrigger>>) {
  const f = fixture ?? await setupTrigger({ kind: "webhook" });
  const grant = f.access.targets.find(t => t.capability === "cloudwatch:metrics" && t.providerResourceId.endsWith(":" + resource))!;
  const { data: consent } = await f.s.connectorGovernance.create(f.issuer, workspace, f.connectorId, {
    expectedRevision: f.access.revision, principalId: f.principal.principalId, target: grant, expiresAt: Date.UTC(2026, 0, 15),
    authorisation: { kind: "background-consent", agentProfileId: lambdaScoutProfile, agentProfileVersionId: lambdaScoutProfile + "-v2",
      selectionRevision: 0, delegationId: null } }, current);
  const input = { agentProfileId: lambdaScoutProfile, agentProfileVersionId: lambdaScoutProfile + "-v2", selectionRevision: 0,
    consentIds: [consent.grants.at(-1)!.id], schedule,
    monitoring: { signal, periodSeconds, lookbackMinutes } };
  const { data: trigger } = await f.s.triggers.create(f.principal, workspace, input, current);
  const configure = (id: string, triggerVersion: number, expectedVersion: number) => f.s.scouts.configure(f.principal, workspace, id,
    { generation: trigger.generation, triggerVersion, expectedVersion,
    ...(handoff && { destination: { agentProfileId: f.input.agentProfileId, agentProfileVersionId: f.v.id, consentIds: f.input.consentIds, selectionRevision: 0 } }),
    policy: { metric: signal, unit: lambdaSignal(signal).unit, lookbackMinutes, minSamples: 1, baseline: null,
      rule: { id: "limit", kind: "threshold", comparator: "gt", threshold } } }, current);
  await configure(trigger.id, 1, 0);
  const tick = async (ms = 900000) => {
    f.advance(ms);
    await f.s.triggers.tick();
    await f.s.executionWorker.processNext();
    return (await f.s.scouts.inspect(f.principal, workspace, trigger.id, current, "current")).data;
  };
  return { ...f, tick, configure, trigger, consent, monitorInput: input };
}

it("resumes a migrated Scout only after fresh background consent, trigger version and reviewed policy", async () => {
  const f = await monitoring();
  const { s, principal, issuer, trigger, created } = f;
  await s.workspaces.changeMemberRole(principal,workspace,(await s.identity.memberships.findByWorkspaceAndUser(workspace,issuer.principalId))!.id,"owner");
  await s.workspaces.addMember({...principal,principalId:"user-maya"},"workspace-checkout","olivia@example.test","editor");
  for (const job of [trigger,created]) await s.triggers.change(principal,workspace,job.id,"pause",job.revision,job.generation,current);
  const generation = trigger.generation;
  const plan = (await s.migrations.assess(issuer,workspace,{generation,to:"independent",groupAction:"retain"},"migration-scout",current)).data;
  expect(plan.blockers).toEqual([]);
  await s.migrations.decide(issuer,workspace,plan.id,{generation,decision:"confirm",expectedRevision:plan.revision},"migration-scout",current);
  const metrics = vi.spyOn(f.provider,"metrics");
  f.advance(900000); await s.triggers.tick();
  expect(await f.rows()).toHaveLength(0); expect(metrics).toHaveBeenCalledTimes(0);
  const version = s.compositionRepository.history(lambdaScoutProfile)[0]!;
  const connectorId = version.connectorBindings[0]!.connectorId;
  const access = (await s.connectorGovernance.inspect(issuer,workspace,connectorId,current)).data;
  const target = access.targets.find(t => t.providerResourceId.endsWith(":checkout") && t.capability === "cloudwatch:metrics")!;
  const consent = (await s.connectorGovernance.create(issuer,workspace,connectorId,{expectedRevision:access.revision,principalId:principal.principalId,target,
    expiresAt:Date.UTC(2026,0,15),authorisation:{kind:"background-consent",agentProfileId:lambdaScoutProfile,agentProfileVersionId:version.id,selectionRevision:0,delegationId:null}},current)).data;
  const input = {...f.monitorInput,agentProfileVersionId:version.id,consentIds:[consent.grants[0]!.id]};
  const revision = trigger.revision + 1;
  await expect(s.triggers.change(principal,workspace,trigger.id,"resume",revision,generation,current)).rejects.toThrow();
  await s.triggers.change(principal,workspace,trigger.id,"version",revision,generation,current,input);
  await f.configure(trigger.id,2,1);
  f.advance(900000); await s.triggers.tick(); expect(metrics).toHaveBeenCalledTimes(0);
  await s.triggers.change(principal,workspace,trigger.id,"resume",revision+1,generation,current);
  expect((await f.tick()).latestMeasurement?.complete).toBe(true);
  expect(metrics).toHaveBeenCalledTimes(1); expect(await f.rows()).toHaveLength(1);
});

it.each(["pause", "cancel", "version", "contending owner", "reset"] as const)(
  "invalidates held report maintenance across %s and admits only fresh monitoring", async mutation => {
    const f = await monitoring();
    const { s, trigger, principal } = f;
    const metrics = vi.spyOn(f.provider, "metrics"), logs = vi.spyOn(f.provider, "logs");
    const admission = vi.spyOn(s.executionService, "admitTrigger");
    const entered = latch(), release = latch();
    const commit = s.identity.commitMonitoringEvents.bind(s.identity);
    vi.spyOn(s.identity, "commitMonitoringEvents").mockImplementationOnce(async (events, apply) => {
      expect(events[0]?.action).toBe("scout:report");
      entered.open(); await release.wait;
      return commit(events, apply);
    });
    f.advance(86400000);
    const held = s.triggers.tick();
    await entered.wait;
    const change = (command: "pause" | "resume" | "cancel" | "version", revision: number) =>
      s.triggers.change(principal, workspace, trigger.id, command, revision, trigger.generation, current, f.monitorInput);
    if (mutation === "reset") await f.runtime.reset();
    else if (mutation === "contending owner") {
      await s.triggers.tick();
      expect(admission).not.toHaveBeenCalled();
      const changing = latch(), finish = latch();
      const save = s.identity.commitTrigger.bind(s.identity);
      vi.spyOn(s.identity, "commitTrigger").mockImplementationOnce(async (event, apply) => {
        changing.open(); await finish.wait; return save(event, apply);
      });
      const pause = change("pause", trigger.revision);
      await changing.wait;
      release.open(); await held;
      await expect(change("cancel", trigger.revision)).rejects.toThrow("Trigger changed");
      await s.triggers.tick();
      finish.open(); await pause;
    } else await change(mutation, trigger.revision);
    release.open(); await held;
    await s.executionWorker.processNext();
    expect(admission).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(await f.rows()).toHaveLength(0);
    expect(metrics).not.toHaveBeenCalled();
    expect(logs).not.toHaveBeenCalled();
    expect(f.configuration).not.toHaveBeenCalled();
    expect((await s.identity.audit.listByOrganisation(principal.organisationId)).filter(e => e.action === "scout:report")).toEqual([]);
    if (mutation === "reset") {
      const fixture = await setupTrigger({kind:"webhook"}, false, undefined, f.platform);
      const fresh = await monitoring("Errors", 2, false, "checkout", f.monitorInput.schedule, 15, 60, fixture);
      expect(fresh.trigger.generation).toBeGreaterThan(trigger.generation);
      expect((await fresh.tick()).latestMeasurement?.complete).toBe(true);
    } else {
      let id = trigger.id;
      if (mutation === "cancel") {
        id = (await s.triggers.create(principal, workspace, f.monitorInput, current)).data.id;
        await f.configure(id, 1, 0);
      } else if (mutation === "version") await f.configure(id, 2, 1);
      else await change("resume", trigger.revision + 1);
      f.advance(900000); await s.triggers.tick(); await s.executionWorker.processNext();
      expect((await s.scouts.inspect(principal, workspace, id, current)).data.latestMeasurement?.complete).toBe(true);
    }
    expect(metrics).toHaveBeenCalledTimes(1);
  });

it("counts only active phases after configuration and revises the same period on late terminal delivery", async () => {
  const f = await monitoring();
  await f.tick();
  f.advance(6 * 60000);
  const change = async (command: "pause" | "resume") => {
    const t = (await f.s.triggers.inspect(f.principal, workspace, f.trigger.id, current)).data;
    await f.s.triggers.change(f.principal, workspace, t.id, command, t.revision, t.generation, current);
  };
  await change("pause");
  f.advance(60 * 60000);
  await change("resume"); // 01:21, next due at 01:36.
  const held = vi.spyOn(f.s.scouts, "terminal").mockResolvedValueOnce(undefined);
  const pending = await f.tick();
  const prior = pending.reports![0]!;
  expect(prior).toMatchObject({expected:2, actualOccurrences:2, retainedObservations:1, missing:1, coveredMinutes:15});
  held.mockRestore();
  const later = await f.tick();
  const late = (await f.rows()).find(r => r.trigger?.occurrenceId !== pending.latestAttempt!.occurrenceId &&
    r.id !== later.latestAttempt!.executionId)!;
  await f.s.scouts.terminal(late);
  const revised = (await f.s.scouts.inspect(f.principal, workspace, f.trigger.id, current)).data;
  expect(revised.readings.at(-1)).toMatchObject({disposition:"historical", observation:{dueAt:"2026-01-01T01:36:00.000Z"}});
  expect(revised.reports![0]).toMatchObject({id:prior.id, expected:3, actualOccurrences:3, missing:0, coveredMinutes:45, total:null});
  await f.configure(f.trigger.id, 1, 1);
  const replacement = await f.tick();
  expect(replacement.reports![0]).toMatchObject({expected:1, actualOccurrences:1, eligible:1, missing:0, coveredMinutes:15});
});

it("versions a captured report on late evidence and keeps replacement consent independent of historical versions", async () => {
  const f = await monitoring(), service = f.s.artifacts;
  const first = await f.tick();
  const report = first.reports![0]!;
  const source = { kind:"lambda-scout-summary" as const, triggerId:f.trigger.id, scoutId:first.definition.id, scoutVersion:1,
    cadence: report.cadence, start: report.interval.start, end: report.interval.end };
  const capture = (key: string, selected = source) => service.capture(f.principal, workspace,
    { source:selected, generation:f.trigger.generation, idempotencyKey:key }, current);
  f.advance(900000); await f.s.triggers.tick();
  const pending = (await f.s.scouts.inspect(f.principal, workspace, f.trigger.id,current)).data.reports![0]!;
  const v1 = (await capture("initial")).data, id = v1.artifactId;
  const read = (n: number) => service.exact(f.principal,workspace,id,n,current);
  const original = (await read(1)).data;
  expect(original.content).toEqual(pending);
  f.advance(1000); await f.s.executionWorker.processNext();
  await expect(capture("initial")).rejects.toThrow();
  const [v2, replay] = await Promise.all([capture("late"),capture("concurrent")]);
  expect(v2.data).toEqual({ artifactId:id, version:2 }); expect(replay.data).toEqual(v2.data);
  const latest = (await read(2)).data;
  expect(latest.content).toMatchObject({ id:report.id, retainedObservations:2,missing:0 });
  expect(original.content).toMatchObject({ id:report.id, retainedObservations:1,missing:1 });
  expect(original.version.createdAt).not.toBe(latest.version.createdAt);
  expect(original.provenance.observations).toHaveLength(1); expect(latest.provenance.observations).toHaveLength(2);
  expect((await read(1)).data).toEqual(original);
  const exportJson = async (version: number) => (await service.exportVersion(f.principal,workspace,id,version,"json",f.trigger.generation,current)).data;
  const firstDownload = await exportJson(1), secondDownload = await exportJson(2);
  expect(JSON.parse(firstDownload.text)).toMatchObject({ version:1, digest:original.version.digest, content:{retainedObservations:1, missing:1} });
  expect(JSON.parse(secondDownload.text)).toMatchObject({ version:2, digest:latest.version.digest, content:{retainedObservations:2, missing:0} });
  expect(firstDownload.digest).not.toBe(secondDownload.digest);
  expect(await exportJson(1)).toEqual(firstDownload);
  const held = await service.history(f.principal,workspace,id,current);
  expect(held.data.map(v => v.version)).toEqual([2,1]);
  const old = f.consent.grants.at(-1)!;
  const { data:revoked } = await f.s.connectorGovernance.revoke(f.issuer,workspace,f.connectorId,old.id,f.consent.revision,current);
  expect(held.current()).toBe(false); await expect(read(1)).rejects.toThrow();
  const { data:fresh } = await f.s.connectorGovernance.create(f.issuer,workspace,f.connectorId,{ expectedRevision:revoked.revision,
    target:old.target,principalId:f.principal.principalId,authorisation:old.authorisation,expiresAt:old.expiresAt },current);
  const t = (await f.s.triggers.inspect(f.principal,workspace,f.trigger.id,current)).data;
  await f.s.triggers.change(f.principal,workspace,t.id,"version",t.revision,t.generation,current,
    { ...f.monitorInput,consentIds:[fresh.grants.at(-1)!.id] });
  await f.configure(t.id,2,1); await f.tick();
  const replacement = await capture("replacement",{ ...source,scoutVersion:2 });
  expect(replacement.data.artifactId).not.toBe(id);
  expect(replacement.data.version).toBe(1);
  await expect(read(2)).rejects.toThrow();
  expect((await service.list(f.principal,workspace,undefined,current)).data.items.map(a => a.id)).toEqual([replacement.data.artifactId]);
  expect(f.s.artifactRepository.get(id)?.versions).toHaveLength(2);
  expect(f.s.artifactRepository.get(replacement.data.artifactId)?.versions).toHaveLength(1);
});

it("exports the retained UTC week with its original unit, partial coverage and unavailable total", async () => {
  const f = await monitoring(), state = await f.tick();
  const week = state.reports!.find(r => r.cadence === "weekly" && r.retainedObservations === 1)!;
  expect(week.interval).toEqual({start:"2025-12-29T00:00:00.000Z",end:"2026-01-05T00:00:00.000Z"});
  const source = { kind:"lambda-scout-summary" as const, triggerId:f.trigger.id, scoutId:state.definition.id, scoutVersion:1,
    cadence:week.cadence,start:week.interval.start,end:week.interval.end };
  const a = f.s.artifacts, g = f.trigger.generation;
  const { artifactId } = (await a.capture(f.principal,workspace,{source,generation:g,idempotencyKey:"week"},current)).data;
  const file = (await a.exportVersion(f.principal,workspace,artifactId,1,"json",g,current)).data;
  expect(JSON.parse(file.text)).toMatchObject({ version:1,observationWindow:week.interval,completeness:"partial",
    content:{cadence:"weekly",metric:week.metric,unit:week.unit,total:null,coveredMinutes:15,periodMinutes:10080} });
});

it("keeps a revoked investigation reference out of subsequent Scout captures", async () => {
  const f = await monitoring("Errors", -1, true);
  const first = await f.tick(); await f.s.executionWorker.processNext();
  const r = first.reports![0]!, service = f.s.artifacts;
  const source = { kind:"lambda-scout-summary" as const,scoutId:first.definition.id,scoutVersion:1,triggerId:f.trigger.id,
    cadence:r.cadence,start:r.interval.start,end:r.interval.end };
  const save = (key: string) => service.capture(f.principal,workspace,{source,generation:f.trigger.generation,idempotencyKey:key},current);
  const id = (await save("with-reference")).data.artifactId;
  const read = (v: number) => service.exact(f.principal,workspace,id,v,current);
  const held = await read(1);
  expect(held.data.content).toMatchObject({ investigations:[expect.stringMatching(/^insights-/u)] });
  await f.s.connectorGovernance.revoke(f.issuer,workspace,f.connectorId,f.input.consentIds[0]!,f.consent.revision,current);
  expect(held.current()).toBe(false);
  await expect(read(1)).rejects.toThrow();
  expect((await save("without-reference")).data).toEqual({artifactId:id,version:2});
  expect((await read(2)).data.content).toMatchObject({investigations:[],retainedObservations:1});
  expect((await service.history(f.principal,workspace,id,current)).data.map(v => v.version)).toEqual([2]);
});

it("archives from the latest eligible Scout version when only the newer investigation loses authority", async () => {
  const f = await monitoring("Errors", -1, true);
  const { artifacts, artifactRepository, artifactStorage } = f.s;
  const { data } = await f.s.scouts.inspect(f.principal, workspace, f.trigger.id, current, "current");
  const report = data.reports![0]!;
  const source = { kind: "lambda-scout-summary" as const, scoutId: data.definition.id, scoutVersion: data.definition.version,
    triggerId: f.trigger.id, cadence: report.cadence, start: report.interval.start, end: report.interval.end };
  const save = (idempotencyKey: string) => artifacts.capture(f.principal, workspace,
    { source, generation: f.trigger.generation, idempotencyKey }, current);
  const { artifactId: id } = (await save("before-handoff")).data;
  const read = (version: number) => artifacts.exact(f.principal, workspace, id, version, current);
  const first = (await read(1)).data;
  expect(first.content).toMatchObject({ investigations: [] });
  await f.tick();
  await f.s.executionWorker.processNext();
  expect((await save("after-handoff")).data).toEqual({ artifactId: id, version: 2 });
  const second = await read(2);
  expect(second.data.content).toMatchObject({ investigations: [expect.stringMatching(/^insights-/u)] });
  const originals = artifactRepository.get(id)!.versions;
  const bytes = async () => Promise.all(originals.map(async v => {
    const stored = await artifactStorage.read(v);
    if (stored.status !== "available") throw Error("Expected retained bytes");
    return stored.text;
  }));
  const originalBytes = await bytes();
  await f.s.connectorGovernance.revoke(f.issuer, workspace, f.connectorId, f.input.consentIds[0]!, f.consent.revision, current);
  expect(second.current()).toBe(false);
  await expect(read(2)).rejects.toThrow();
  expect((await read(1)).data).toEqual(first);
  const metadata = (await artifacts.inspect(f.principal, workspace, id, current)).data;
  expect(metadata).toMatchObject({ latestVersion: 1, revision: 2, status: "active" });
  const archive = (revision: number, generation: number, session = current) =>
    artifacts.archive(f.principal, workspace, id, revision, generation, session);
  await expect(archive(1, metadata.generation)).rejects.toThrow("Artifact changed");
  await expect(archive(metadata.revision, metadata.generation + 1)).rejects.toThrow();
  await expect(archive(metadata.revision, metadata.generation, () => false)).rejects.toThrow();
  const deny = await f.s.resourceGrants.add(f.principal, workspace, { resourceType: "artifact", resourceId: id,
    actions: ["artifact:manage"], effect: "deny", subjectType: "user", subjectId: f.principal.principalId, expiresAt: null });
  await expect(archive(metadata.revision, metadata.generation)).rejects.toThrow();
  const exportSelected = (version: number) => artifacts.exportVersion(f.principal, workspace, id, version, "json", metadata.generation, current);
  const download = await exportSelected(1);
  expect(JSON.parse(download.data.text)).toMatchObject({ version: 1, content: first.content });
  await expect(exportSelected(2)).rejects.toThrow();
  await f.s.resourceGrants.remove(f.principal, workspace, deny.id);
  expect((await archive(metadata.revision, metadata.generation)).current()).toBe(true);
  expect((await exportSelected(1)).data).toEqual(download.data);
  expect((await artifacts.history(f.principal, workspace, id, current)).data).toEqual([first.version]);
  await expect(read(2)).rejects.toThrow();
  expect((await read(1)).data).toEqual(first);
  await expect(save("after-archive")).rejects.toThrow("Artifact changed");
  expect(artifactRepository.list(metadata)).toEqual([expect.objectContaining({ id, revision: 3, latestVersion: 2, status: "archived" })]);
  expect(originals).toHaveLength(2);
  expect(artifactRepository.get(id)!.versions).toEqual(originals);
  expect(await bytes()).toEqual(originalBytes);
  const events = (await f.s.identity.audit.listByOrganisation(metadata.organisationId)).filter(e => e.action === "artifact:archive");
  expect(events).toEqual([expect.objectContaining({ resourceId: id, actorId: f.principal.principalId, workspaceId: workspace,
    requestId: f.principal.requestId, metadata: { revisionId: "1", correlationId: report.id.length <= 128 ? report.id : originals[0]!.fingerprint } })]);
});

it("uses a native read-only graph for the original occurrence even on late dispatch", async () => {
  const f = await monitoring();
  const state = await f.tick(19 * 60000);
  const [run] = await f.rows();
  expect(run?.terminalOutcome).toMatchObject({ status: "succeeded" });
  expect(state.latestMeasurement).toMatchObject({ metric: "Errors", unit: "Count", samples: 15,
    refs: [expect.stringMatching(/^tool:/u)], window: { start: "2026-01-01T00:00:00.000Z", end: "2026-01-01T00:15:00.000Z" } });
  expect(state.latestAssessment?.verdict).toBe("normal");
  expect(state.episodes).toHaveLength(0);
  expect(state.intents).toHaveLength(0);
  expect(await f.rows()).toHaveLength(1);
});

it("investigates each opening with separate Insights consent and preserves the opening across redelivery", async () => {
  const f = await monitoring("Duration", 400, true);
  for (let i = 0; i < 4; i++) expect((await f.tick()).latestAssessment?.verdict).toBe("normal");
  const opened = await f.tick();
  expect(opened.latestMeasurement).toMatchObject({value:609, unit:"Milliseconds", samples:15,
    window:{start:"2026-01-01T01:00:00.000Z",end:"2026-01-01T01:15:00.000Z"}});
  expect(opened.handoffs).toMatchObject([{ state: "admitted", executionStatus: "queued" }]);
  await f.s.executionWorker.processNext();
  const follow = (await f.rows()).find(r => r.agentProfileId === f.input.agentProfileId)!;
  expect(follow.terminalOutcome).toMatchObject({ status: "succeeded" });
  const report = await f.s.executionService.getResult(f.principal, workspace, follow.id, "investigation");
  expect(report).toMatchObject({ incident: opened.latestMeasurement!.window, baseline: null,
    resources: [{ resourceId: opened.latestMeasurement!.target.resourceId }], mode: "simulated-graph" });
  const original = (await f.rows()).find(r => r.id === opened.latestAttempt!.executionId)!;
  await f.s.scouts.terminal(original);
  expect((await f.tick()).episodes).toMatchObject([{ state: "open", anomalousCount: 2 }]);
  expect((await f.tick()).episodes).toMatchObject([{ state: "recovered" }]);
  for (let i = 0; i < 5; i++) await f.tick();
  const recur = await f.tick();
  expect(recur.readings.slice(4,7).map(r => r.observation.value)).toEqual([609,609,179]);
  expect(recur.latestMeasurement?.value).toBe(609);
  expect(recur.episodes).toHaveLength(2);
  expect(recur.intents).toHaveLength(2);
  await f.s.executionWorker.processNext();
  const rows = await f.rows();
  expect(rows.filter(r => r.agentProfileId === f.input.agentProfileId && r.status === "succeeded")).toHaveLength(2);
  expect(rows.filter(r => r.agentProfileId === lambdaScoutProfile)).toHaveLength(13);
}, 30000);

it("keeps the episode when independently reviewed Insights authority is revoked", async () => {
  const f = await monitoring("Errors", -1, true);
  await f.s.connectorGovernance.revoke(f.issuer, workspace, f.connectorId, f.input.consentIds[0]!, f.consent.revision, current);
  const opened = await f.tick();
  expect(opened.handoffs).toMatchObject([{ state: "blocked", executionId: null }]);
  expect(opened.intents).toHaveLength(1);
  expect(await f.rows()).toHaveLength(1);
  expect(f.configuration).not.toHaveBeenCalled();
});

it("requires the exact protected destination record for each reference while preserving its original Scout history", async () => {
  const f = await monitoring("Errors", -1, true);
  await f.tick(); await f.s.executionWorker.processNext();
  const inspect = () => f.s.scouts.inspect(f.principal, workspace, f.trigger.id, current, "current");
  const before = await inspect(), handoff = before.data.handoffs[0]!;
  expect(handoff).toMatchObject({state:"admitted", executionStatus:"succeeded"});
  const followId = handoff.executionId!;
  expect(before.data.reports!.flatMap(r => r.investigations)).toEqual([followId, followId]);
  const observe = f.s.executionRepository.observe.bind(f.s.executionRepository);
  const boundary = vi.spyOn(f.s.executionRepository, "observe");
  for (const field of ["withdrawn","id","principal","organisation","workspace","generation","composition","origin"] as const) {
    boundary.mockImplementation((scope, after, guard) => {
      const page = observe(scope, after, guard);
      if (!page || scope.id !== followId) return page;
      if (field === "withdrawn") return null;
      const e = {...page.record};
      switch (field) {
        case "id": e.id = before.data.latestAttempt!.executionId; break;
        case "principal": e.principalId = "another-principal"; break;
        case "organisation": e.organisationId = "another-org"; break;
        case "workspace": e.workspaceId = "another-workspace"; break;
        case "generation": e.simulationGeneration++; break;
        case "composition": e.compositionSnapshot = {...e.compositionSnapshot, agentProfileVersionId:"substitute"}; break;
        case "origin": e.trigger = {...e.trigger!, occurrenceId:"another-opening"}; break;
      }
      return {...page, record:e};
    });
    expect(before.current()).toBe(false);
    const fresh = await inspect();
    expect(fresh.current()).toBe(true);
    expect(fresh.data.handoffs).toMatchObject([{state:"unavailable",executionId:null,executionStatus:null}]);
    expect(fresh.data.readings).toEqual(before.data.readings);
    expect(fresh.data.episodes).toEqual(before.data.episodes);
    expect(fresh.data.reports!.flatMap(r => r.investigations)).toEqual([]);
    expect(JSON.stringify(fresh.data)).not.toContain(followId);
  }
  boundary.mockRestore();
  const recovered = await inspect();
  expect(recovered.data.handoffs).toEqual(before.data.handoffs);
  expect(recovered.data.reports).toEqual(before.data.reports);
  expect((await f.rows()).find(e => e.id === followId)?.terminalOutcome?.status).toBe("succeeded");
});

it("recovers interrupted investigation queue publication with its original reserved identity", async () => {
  const f = await monitoring("Errors", -1, true);
  f.advance(900000);
  await f.s.triggers.tick();
  f.enqueue.mockRejectedValueOnce(Error("Interrupted publication"));
  await expect(f.s.executionWorker.processNext()).rejects.toThrow("published to the queue");
  const follow = (await f.rows()).find(r => r.agentProfileId === f.input.agentProfileId)!;
  expect(follow.status).toBe("queued");
  await f.s.executionWorker.processNext();
  await f.s.executionWorker.processNext();
  expect((await f.rows()).filter(r => r.agentProfileId === f.input.agentProfileId)).toMatchObject([{ id: follow.id, status: "succeeded" }]);
});

it.each(["ErrorRate","Duration"] as const)("treats absent %s on the archive as indeterminate and retains the previous observation", async signal => {
  const f = await monitoring(signal, -1, false, "archive");
  await f.tick(); await f.tick();
  const before = await f.tick();
  expect(before.latestMeasurement?.complete).toBe(true);
  const missing = await f.tick();
  expect(missing.latestAssessment?.verdict).toBe("indeterminate");
  expect(missing.latestMeasurement?.id).toBe(before.latestMeasurement?.id);
  expect(missing.episodes).toMatchObject([{ state:"open" }]);
  expect(missing.intents).toHaveLength(1);
});
it("summarises retained measurements without inventing missing or overlapping totals", async () => {
  const f = await monitoring("Errors", -1);
  await f.tick();
  const state = await f.tick(45 * 60000);
  const report = state.reports![0]!;
  expect(report).toMatchObject({ cadence:"daily", eligible:2, expected:4, missing:2, coveredMinutes:30, complete:false,
    completeObservations:2, total:null, opened:1, ongoing:1 });
  const again = await f.s.scouts.inspect(f.principal,workspace,f.trigger.id,current,"current");
  expect(again.data.reports).toEqual(state.reports);
  expect(state.reports![2]).toMatchObject({ cadence:"weekly", complete:false, periodMinutes:10080 });
});

it("coalesces calendar rollovers and commits one daily and weekly report receipt per closed period", async () => {
  const at = "2026-01-05T00:00:00.000Z"; // Monday midnight ends both periods.
  const f = await monitoring("Errors", -1, false, "checkout", {kind:"once", at});
  const result = await f.tick(4 * 86400000);
  await Promise.all([f.s.triggers.tick(), f.s.triggers.tick()]);
  const scheduled = result.reports!.filter(r => r.scheduled);
  expect(scheduled.map(r => r.cadence)).toEqual(["daily", "weekly"]);
  for (const r of scheduled) expect(r).toMatchObject({interval:{end:at},complete:false,total:null,
    expected:1,actualOccurrences:1,eligible:1,coveredMinutes:15,opened:0});
  for (const r of result.reports!.filter(r => !r.scheduled)) expect(r).toMatchObject({interval:{start:at},eligible:0,opened:1});
  const audits = await f.s.identity.audit.listByOrganisation(f.principal.organisationId);
  expect(audits.filter(a => a.action === "scout:report").map(a => a.metadata.correlationId).sort()).toEqual(scheduled.map(r => r.id).sort());
});

it("counts a skipped occurrence separately from a coalesced opportunity and a dispatched run awaiting evidence", async () => {
  const f = await monitoring();
  f.advance(15 * 60000); await f.s.triggers.tick();
  f.advance(30 * 60000); await f.s.triggers.tick();
  const inspect = async () => (await f.s.scouts.inspect(f.principal, workspace, f.trigger.id, current)).data.reports![0];
  expect(await inspect()).toMatchObject({expected:3,actualOccurrences:2,retainedObservations:0,missing:3,skipped:1,coveredMinutes:0,total:null});
  await f.s.executionWorker.processNext();
  expect(await inspect()).toMatchObject({expected:3,actualOccurrences:2,retainedObservations:1,missing:2,skipped:1,coveredMinutes:15,total:null});
});

it.each(["Throttles", "Errors", "Invocations", "Duration", "ErrorRate"] as const)(
  "distinguishes complete zero traffic from missing data for %s", async signal => {
    const f = await monitoring(signal, 0, false, "archive", {kind:"once", at:"2026-01-01T01:10:00.000Z"}, 10);
    const result = await f.tick(70 * 60000);
    const measured = signal !== "Duration" && signal !== "ErrorRate";
    expect(result.readings[0]?.observation).toMatchObject({value:measured ? 0 : null, samples:10, complete:measured});
    expect(result.latestAssessment?.verdict).toBe(measured ? "normal" : "indeterminate");
    expect(result.episodes).toHaveLength(0);
  });

it("preserves partial coverage and unions overlapping measured intervals in summaries", async () => {
  const f = await monitoring("Invocations", 0, false, "archive", {kind:"interval", minutes:15}, 30, 300);
  await f.tick(); await f.tick();
  const complete = await f.tick();
  const partial = await f.tick();
  expect(partial.latestAssessment?.verdict).toBe("indeterminate");
  expect(partial.readings.at(-1)?.observation).toMatchObject({samples:3,complete:false});
  expect(partial.latestMeasurement?.id).toBe(complete.latestMeasurement?.id);
  expect(partial.reports![0]).toMatchObject({coveredMinutes:45,eligible:4,incompleteObservations:1,total:null});
  expect(partial.intents).toHaveLength(1);
});

it("records failed and cancelled attempts without clearing an opening or replacing its last measurement", async () => {
  const f = await monitoring("Invocations", 0);
  const measured = await f.tick();
  vi.spyOn(f.s.executionHandler, "execute").mockRejectedValueOnce(Error("Monitoring interrupted"));
  const failure = await f.tick();
  expect(failure.latestAssessment?.reason).toBe("EXECUTION_FAILED");
  f.advance(900000); await f.s.triggers.tick();
  const pending = (await f.rows()).find(r => r.status === "queued")!;
  await f.s.executionService.cancel(f.principal, workspace, pending.id);
  await f.s.executionWorker.processNext();
  const result = (await f.s.scouts.inspect(f.principal, workspace, f.trigger.id, current, "current")).data;
  expect(result.latestAssessment?.reason).toBe("EXECUTION_CANCELLED");
  expect(result.latestMeasurement).toEqual(measured.latestMeasurement);
  expect(result.episodes).toEqual(measured.episodes);
  expect(result.intents).toEqual(measured.intents);
});

it("rejects incompatible request windows at configuration", async () => {
  const f = await monitoring();
  for (const [lookbackMinutes, periodSeconds] of [[25,60], [13,300], [135,900]] as const) {
    await expect(f.s.triggers.create(f.principal, workspace, { ...f.monitorInput,
      monitoring:{signal:"Errors",periodSeconds,lookbackMinutes}},current)).rejects.toThrow();
  }
  expect(await f.rows()).toHaveLength(0);
});

it.each(["admission", "issue", "assessment", "publication"] as const)("enforces current Scout authority at %s", async boundary => {
  const f = await monitoring("Errors", -1, true);
  const metrics = vi.spyOn(f.provider, "metrics");
  const revoke = () => f.s.connectorGovernance.revoke(f.issuer, workspace, f.connectorId, f.monitorInput.consentIds[0]!, f.consent.revision, current);
  if (boundary === "admission") await revoke();
  if (boundary === "issue" || boundary === "publication") {
    const stage = boundary === "issue" ? "after-admission" : "before-artifact";
    f.barrier.mockImplementation(async name => { if (name === stage) await revoke(); });
  }
  if (boundary === "assessment") {
    const commit = f.s.identity.commitMonitoringEvents.bind(f.s.identity);
    vi.spyOn(f.s.identity,"commitMonitoringEvents").mockImplementation(async (events, apply) => {
      if (events.some(e => e.action === "scout:observe")) await revoke();
      return commit(events,apply);
    });
  }
  f.advance(900000); await f.s.triggers.tick(); await f.s.executionWorker.processNext();
  expect(metrics).toHaveBeenCalledTimes(boundary === "issue" || boundary === "admission" ? 0 : 1);
  expect(await f.rows()).toHaveLength(boundary === "admission" ? 0 : 1);
  const state = f.s.scoutRepository.get("scout-" + f.trigger.id)!;
  expect([state.readings.length,state.episodes.length,state.intents.length]).toEqual([0,0,0]);
  await expect(f.s.scouts.inspect(f.principal,workspace,f.trigger.id,current,"current")).rejects.toThrow();
});

it("blocks an interrupted reservation on source withdrawal and retains its opening", async () => {
  const f = await monitoring("Errors",-1,true);
  f.advance(900000); await f.s.triggers.tick();
  vi.spyOn(f.s.executionRepository,"create").mockRejectedValueOnce(Error("Admission interrupted"));
  await expect(f.s.executionWorker.processNext()).rejects.toThrow();
  const reserved = f.s.scoutRepository.get("scout-" + f.trigger.id)!;
  expect(reserved.handoffs?.[0]?.state).toBe("reserved");
  await f.s.connectorGovernance.revoke(f.issuer,workspace,f.connectorId,f.monitorInput.consentIds[0]!,f.consent.revision,current);
  await f.s.executionWorker.processNext();
  const final = f.s.scoutRepository.get(reserved.definition.id)!;
  expect(final.handoffs).toMatchObject([{id:reserved.handoffs![0]!.id,state:"blocked"}]);
  expect(final.intents).toEqual(reserved.intents);
  expect(await f.rows()).toHaveLength(1);
});

it("requires the original destination at handoff admission and after a queued delivery", async () => {
  for (const withdrawAt of ["admission", "worker"]) {
    const f = await monitoring("Errors",-1,true);
    const metrics = vi.spyOn(f.provider,"metrics");
    const logs = vi.spyOn(f.provider,"logs");
    const revoke = () => f.s.connectorGovernance.revoke(f.issuer,workspace,f.connectorId,f.input.consentIds[0]!,f.consent.revision,current);
    f.advance(900000); await f.s.triggers.tick();
    if (withdrawAt === "admission") {
      const create = f.s.executionRepository.create.bind(f.s.executionRepository);
      vi.spyOn(f.s.executionRepository,"create").mockImplementationOnce(async (...args) => {
        await revoke();
        return create(...args);
      });
    }
    await f.s.executionWorker.processNext();
    if (withdrawAt === "worker") { await revoke(); await f.s.executionWorker.processNext(); }
    const runs = (await f.rows()).filter(r => r.agentProfileId === f.input.agentProfileId);
    expect(runs).toHaveLength(withdrawAt === "admission" ? 0 : 1);
    if (runs.length) expect(runs[0]?.status).toBe("failed");
    const opened = (await f.s.scouts.inspect(f.principal,workspace,f.trigger.id,current,"current")).data;
    expect(opened.episodes).toMatchObject([{state:"open"}]);
    expect(opened.intents).toHaveLength(1);
    expect(opened.handoffs).toMatchObject([{state:withdrawAt === "admission" ? "blocked" : "unavailable",executionId:null}]);
    expect(metrics).toHaveBeenCalledTimes(1);
    expect(f.configuration).not.toHaveBeenCalled();
    expect(logs).not.toHaveBeenCalled();
  }
});

it("rejects substituted tool evidence before any observation or investigation is committed", async () => {
  const f = await monitoring("Errors", -1, true);
  vi.spyOn(f.s.scouts,"terminal").mockResolvedValueOnce(undefined);
  f.advance(900000); await f.s.triggers.tick(); await f.s.executionWorker.processNext();
  const [source] = await f.rows();
  const consume = () => f.s.scouts.consume(f.trigger.id,1,source!.trigger!.occurrenceId,source!.id);
  const read = InMemoryToolResults.prototype.consumed;
  const store = vi.spyOn(InMemoryToolResults.prototype,"consumed");
  try {
    for (const field of ["connector", "invocation", "attempt", "result", "unit", "window", "metric", "sampleCount"]) {
      store.mockImplementation(function (this: InMemoryToolResults, execution) {
        return read.call(this,execution).map(entry => {
          if (field === "connector") return {...entry,result:{...entry.result,connectorId:"substitute"}};
          if (field === "invocation") return {...entry,invocationId:"substitute"};
          if (field === "attempt") return {...entry,result:{...entry.result,attemptId:"substitute"}};
          if (field === "result") return {...entry,ref:"tool:substitute"};
          const value = entry.result.value;
          if (!value || typeof value !== "object" || Array.isArray(value)) return entry;
          const change: Record<string,ModelJson> = field === "unit" ? {unit:"Milliseconds"} : field === "metric" ? {metric:"Duration"} :
            field === "sampleCount" ? {datapoints:[]} : {window:{start:"2026-01-01T00:15:00.000Z",end:"2026-01-01T00:30:00.000Z"}};
          return {...entry,result:{...entry.result,value:{...value,...change}}};
        });
      });
      await expect(consume()).rejects.toThrow();
      expect(f.s.scoutRepository.get("scout-" + f.trigger.id)!.readings).toHaveLength(0);
    }
  } finally { store.mockRestore(); }
  await consume();
  expect(f.s.scoutRepository.get("scout-" + f.trigger.id)!.intents).toHaveLength(1);
});
