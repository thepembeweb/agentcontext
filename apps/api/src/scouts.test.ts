import { expect, it, vi } from "vitest";
import * as application from "@agentcontext/application";
import { ScoutInspectionDto, ScoutPolicyDto } from "@agentcontext/contracts";
import { owner, workspace } from "./graph-test-fixture";
import { current, setupTrigger } from "./trigger-test-fixture";
import { trajectory } from "./trace-test-fixture";

const policy = { metric: "verified-minutes", unit: "Minutes", lookbackMinutes: 15, minSamples: 1, baseline: null,
  rule: { id: "coverage", kind: "threshold" as const, comparator: "gte" as const, threshold: 0 } };
async function fixture(threshold = 0, metric = policy.metric) {
  const f = await setupTrigger(undefined, false, "How many errors did checkout observe in the last 15 minutes?");
  const configure = (expectedVersion: number, triggerVersion = 1) => f.s.scouts.configure(owner, workspace, f.created.id,
    { generation: f.created.generation, triggerVersion, expectedVersion, policy: { ...policy, metric, rule: { ...policy.rule, threshold } } }, current);
  await configure(0);
  const inspect = async (scope?: "current") => ScoutInspectionDto.parse((await f.s.scouts.inspect(owner, workspace, f.created.id, current, scope)).data);
  const due = async () => { f.advance(900_000); await f.s.triggers.tick(); await f.s.triggers.tick(); };
  return { ...f, configure, inspect, due };
}

it("consumes a native scheduled result and replay through the queue with one opening intent", async () => {
  const f = await fixture();
  await f.due();
  await f.s.executionWorker.processNext();
  const [done] = await f.rows();
  expect(done!.terminalOutcome?.status).toBe("succeeded");
  const original = done!.trigger!;
  await Promise.all(Array.from({ length: 3 }, () => f.s.scouts.consume(f.created.id, 1, original.occurrenceId, done!.id)));
  const state = await f.inspect();
  expect(state.readings).toHaveLength(1);
  expect(state.readings[0]).toMatchObject({ observation: { value: 15, samples: 15, complete: true, occurrenceId: original.occurrenceId,
    executionId: done!.id, refs: [expect.stringMatching(/^tool:/u)], window: { start: "2026-01-01T00:00:00.000Z", end: "2026-01-01T00:15:00.000Z" } },
    assessment: { verdict: "anomalous" } });
  expect(state.intents).toMatchObject([{ status: "pending", recipientId: owner.principalId, episodeId: state.episodes[0]!.id }]);
  expect(state.investigationIntents[0]).toMatchObject({ executionId: done!.id, principalId: owner.principalId, refs: state.intents[0]!.refs });
  expect(await f.history()).toHaveLength(1);
  expect(await f.rows()).toHaveLength(1);
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  expect(trajectory(f.s, done!).filter(e => e.detail.kind === "scout-observation")).toHaveLength(1);
  const logs = await f.s.identity.audit.listByOrganisation(owner.organisationId);
  expect(logs.filter(e => e.action === "scout:intent")).toHaveLength(1);
  expect(logs.filter(e => e.action === "scout:observe")).toHaveLength(1);
});

function counts(f: Awaited<ReturnType<typeof fixture>>) {
  const row = f.s.scoutRepository.get("scout-" + f.created.id)!;
  return [row.readings.length, row.episodes.length, row.intents.length];
}

it.each([["normal", 16], ["anomalous", 0]] as const)("records failure after a native %s reading and deduplicates redelivery", async (verdict, threshold) => {
  const f = await fixture(threshold);
  await f.due(); await f.s.executionWorker.processNext();
  const first = await f.inspect();
  expect(first.latestAssessment?.verdict).toBe(verdict);
  vi.spyOn(f.s.executionHandler, "execute").mockRejectedValueOnce(Error("private failure detail"));
  await f.due(); await f.s.executionWorker.processNext();
  const failed = (await f.rows()).find(r => r.status === "failed")!;
  expect(failed.terminalOutcome?.status).toBe("failed");
  await Promise.all([f.s.scouts.terminal(failed), f.s.scouts.terminal(failed)]);
  const second = await f.inspect();
  expect(second.latestAttempt).toEqual({ observationId: second.readings[1]!.observation.id, version: 1, triggerVersion: 1, triggerId: f.created.id,
    occurrenceId: failed.trigger!.occurrenceId, executionId: failed.id, completedAt: failed.completedAt, status: "failed",
    window: { start: "2026-01-01T00:15:00.000Z", end: "2026-01-01T00:30:00.000Z" } });
  expect(second.latestAssessment).toMatchObject({ observationId: second.latestAttempt!.observationId, verdict: "indeterminate", reason: "EXECUTION_FAILED" });
  expect(second.readings[1]!.observation).toMatchObject({ value: null, samples: 0, complete: false, observedAt: null, refs: [] });
  expect(second.latestMeasurement).toEqual(first.readings[0]!.observation);
  expect(second.episodes).toEqual(first.episodes);
  expect(second.intents).toEqual(first.intents);
  expect(second.readings).toHaveLength(2);
  expect(JSON.stringify(second)).not.toContain("private failure detail");
  await f.due(); await f.s.executionWorker.processNext();
  const fresh = await f.inspect("current");
  expect(fresh.latestAttempt).toMatchObject({ status: "succeeded", observationId: fresh.latestMeasurement!.id });
  expect(fresh.latestAssessment).toMatchObject({ verdict, observationId: fresh.readings[2]!.observation.id });
  expect(fresh.intents).toEqual(first.intents);
  expect(await f.rows()).toHaveLength(3);
  expect((await f.s.executionRepository.findById(failed.id))!.terminalOutcome).toEqual(failed.terminalOutcome);
  expect(f.enqueue).toHaveBeenCalledTimes(3);
});

it("recovers an open episode only on fresh native evidence after a failed execution", async () => {
  // A test source counts verified minutes within a fixed review period. Complete windows can then have distinct
  // values while the native graph, evidence provenance, immutable rule and terminal consumer all stay in use.
  const metric = "review-period-minutes", reviewEnd = Date.parse("2026-01-01T00:15:00.000Z");
  const RealScout = application.ScoutService;
  const source = vi.spyOn(application, "ScoutService").mockImplementation(function (deps: ConstructorParameters<typeof RealScout>[0]) {
    return new RealScout({ ...deps, policy: input => ScoutPolicyDto.parse(input), project(raw, record, version, window) {
      const verified = deps.project(raw, record, version, window);
      if (!verified?.complete) return null;
      const reviewedMinutes = Math.max(0, (Math.min(Date.parse(window.end), reviewEnd) - Date.parse(window.start)) / 60_000);
      return { ...verified, metric, value: reviewedMinutes };
    } });
  });
  const f = await fixture(1, metric).finally(() => source.mockRestore());
  await f.due(); await f.s.executionWorker.processNext();
  const first = await f.inspect();
  expect(first.latestMeasurement?.value).toBe(15);
  expect(first.episodes).toMatchObject([{ state: "open" }]);
  vi.spyOn(f.s.executionHandler, "execute").mockRejectedValueOnce(Error("failed execution"));
  await f.due(); await f.s.executionWorker.processNext();
  const failed = await f.inspect();
  expect(failed.latestAttempt?.status).toBe("failed");
  expect(failed.episodes).toEqual(first.episodes);
  await f.due(); await f.s.executionWorker.processNext();
  const recovered = await f.inspect();
  expect(recovered.latestMeasurement).toMatchObject({ value: 0, samples: 15, complete: true, refs: [expect.stringMatching(/^tool:/u)] });
  expect(recovered.latestAssessment).toMatchObject({ verdict: "normal", observationId: recovered.latestMeasurement!.id });
  expect(recovered.episodes).toMatchObject([{ id: first.episodes[0]!.id, state: "recovered", recoveryObservationId: recovered.latestMeasurement!.id }]);
  expect(recovered.intents).toEqual(first.intents);
  expect(await f.rows()).toHaveLength(3);
  expect(f.enqueue).toHaveBeenCalledTimes(3);
});

it("records cancellation without a measurement, recovery or notification", async () => {
  const f = await fixture();
  await f.due();
  const [queued] = await f.rows();
  await f.s.executionService.cancel(owner, workspace, queued!.id);
  await f.s.executionWorker.processNext();
  expect(await f.inspect()).toMatchObject({ latestAttempt: { status: "cancelled", executionId: queued!.id }, latestMeasurement: null,
    latestAssessment: { verdict: "indeterminate", reason: "EXECUTION_CANCELLED" }, episodes: [], intents: [] });
});

it.each(["commit", "disclosure"])("withdraws original authority at unsuccessful attempt %s", async boundary => {
  const f = await fixture();
  vi.spyOn(f.s.executionHandler, "execute").mockRejectedValueOnce(Error("private failure detail"));
  if (boundary === "commit") {
    const commit = f.s.identity.commitMonitoringEvents.bind(f.s.identity);
    vi.spyOn(f.s.identity, "commitMonitoringEvents").mockImplementation(async (events, apply) => {
      if (events.some(e => e.action === "scout:observe")) await f.revoke();
      return commit(events, apply);
    });
  }
  await f.due(); await f.s.executionWorker.processNext();
  if (boundary === "disclosure") {
    const response = await f.s.scouts.inspect(owner, workspace, f.created.id, current, "current");
    expect(response.data.latestAttempt?.status).toBe("failed");
    await f.revoke();
    expect(response.current()).toBe(false);
  }
  expect(counts(f)).toEqual([boundary === "commit" ? 0 : 1, 0, 0]);
  expect(await f.rows()).toMatchObject([{ status: "failed", workerAttempts: 1 }]);
  await expect(f.inspect("current")).rejects.toThrow();
});

it.each(["withdrawal", "reset"])("isolates current-version measurements after fresh consent and fences %s", async fault => {
  const f = await fixture();
  await f.due(); await f.s.executionWorker.processNext();
  const first = await f.inspect("current");
  expect(first.intents).toHaveLength(1);
  const revoked = (await f.revoke()).data, old = f.access.grants[0]!;
  await expect(f.inspect()).rejects.toThrow();
  await expect(f.inspect("current")).rejects.toThrow();
  const renewed = (await f.s.connectorGovernance.create(f.issuer, workspace, f.connectorId, { expectedRevision: revoked.revision,
    principalId: old.principalId, target: old.target, authorisation: old.authorisation, expiresAt: old.expiresAt }, current)).data;
  const fresh = renewed.grants.at(-1)!;
  const receipt = (await f.s.triggers.inspect(owner, workspace, f.created.id, current)).data;
  await f.s.triggers.change(owner, workspace, f.created.id, "version", receipt.revision, receipt.generation, current,
    { ...f.input, consentIds: f.input.consentIds.map(id => id === old.id ? fresh.id : id) });
  await f.configure(1, 2);
  expect(await f.inspect("current")).toMatchObject({ latestAttempt: null, latestMeasurement: null, readings: [], intents: [] });
  await f.due(); await f.s.executionWorker.processNext();
  const prepared = await f.s.scouts.inspect(owner, workspace, f.created.id, current, "current");
  expect(prepared.current()).toBe(true);
  const second = ScoutInspectionDto.parse(prepared.data), o = second.readings[0]!.observation;
  expect(second.versions.map(v => [v.version, v.triggerVersion, v.occurrenceOffset])).toEqual([[2, 2, 1]]);
  expect(second.latestMeasurement).toEqual(o);
  expect(second.readings).toHaveLength(1);
  expect(second.episodes).toMatchObject([{ version: 2, openingObservationId: o.id }]);
  expect(second.intents).toMatchObject([{ observationId: o.id, refs: o.refs }]);
  expect(second.investigationIntents).toMatchObject([{ version: 2, executionId: o.executionId }]);
  const prior = first.latestMeasurement!;
  for (const hidden of [prior.id, prior.executionId, prior.occurrenceId, ...prior.refs, first.episodes[0]!.id, first.intents[0]!.id])
    expect(JSON.stringify(second)).not.toContain(hidden);
  await expect(f.inspect()).rejects.toThrow();
  expect(counts(f)).toEqual([2, 2, 2]);
  if (fault === "reset") await f.runtime.reset();
  else await f.s.connectorGovernance.revoke(f.issuer, workspace, f.connectorId, fresh.id, renewed.revision, current);
  expect(prepared.current()).toBe(false);
  await expect(f.inspect("current")).rejects.toThrow();
});

it("rejects original execution substitution and cross-workspace, principal and generation changes", async () => {
  const f = await fixture();
  vi.spyOn(f.s.scouts, "terminal").mockResolvedValueOnce(undefined);
  await f.due(); await f.s.executionWorker.processNext();
  const [e] = await f.rows(), id = e!.id, occurrence = e!.trigger!.occurrenceId;
  const consume = () => f.s.scouts.consume(f.created.id, 1, occurrence, id);
  await expect(f.s.scouts.consume(f.created.id, 1, occurrence, "foreign")).rejects.toThrow();
  const find = vi.spyOn(f.s.executionRepository, "findById");
  for (const change of [{ organisationId: "another-org" }, { workspaceId: "another-workspace" }, { principalId: "user-alex" },
    { simulationGeneration: e!.simulationGeneration + 1 }, { trigger: { ...e!.trigger!, version: 2 } },
    { trigger: { ...e!.trigger!, occurrenceId: "another-occurrence" } }, { trigger: { ...e!.trigger!, triggerId: "another-trigger" } },
    { agentProfileId: "foreign-profile" }, { compositionSnapshot: { ...e!.compositionSnapshot, skills: [] } }]) {
    find.mockResolvedValueOnce({ ...e!, ...change });
    await expect(consume()).rejects.toThrow();
  }
  await expect(f.s.scouts.inspect(owner, "another-workspace", f.created.id, current)).rejects.toThrow();
  await expect(f.s.scouts.inspect({ ...owner, principalId: "user-alex" }, workspace, f.created.id, current)).rejects.toThrow();
  expect(counts(f)).toEqual([0, 0, 0]);
});

it.each(["withheld", "consent", "connector", "owner"])("withholds observation and history after %s withdrawal", async fault => {
  const f = await fixture();
  await f.due(); await f.s.executionWorker.processNext();
  const prepared = await f.s.scouts.inspect(owner, workspace, f.created.id, current);
  vi.spyOn(f.s.scouts, "terminal").mockResolvedValueOnce(undefined);
  await f.due(); await f.s.executionWorker.processNext();
  const withheld = fault === "withheld" ? vi.spyOn(f.s.executionRepository, "protectedResult").mockReturnValue(null) : null;
  if (fault === "consent") await f.revoke();
  if (fault === "connector") await f.s.awsConnectors.operate(f.issuer, null, f.connectorId, { operation: "disable",
    expectedRevision: (await f.s.awsConnectors.inspect(f.issuer, null, f.connectorId)).accessRevision });
  if (fault === "owner") {
    const successor = { ...owner, principalId: "user-olivia" };
    const member = (await f.s.identity.memberships.findByWorkspaceAndUser(workspace, successor.principalId))!;
    await f.s.workspaces.changeMemberRole(owner, workspace, member.id, "owner");
    await f.s.workspaces.removeMember(successor, workspace, (await f.s.identity.memberships.findByWorkspaceAndUser(workspace, owner.principalId))!.id);
  }
  const o = (await f.rows()).find(r => !prepared.data.readings.some(read => read.observation.executionId === r.id))!;
  await expect(f.s.scouts.consume(f.created.id, 1, o.trigger!.occurrenceId, o.id)).rejects.toThrow();
  await expect(f.inspect()).rejects.toThrow();
  if (!withheld) await expect(f.configure(1)).rejects.toThrow();
  expect(prepared.current()).toBe(false);
  expect(counts(f)).toEqual([1, 1, 1]);
  withheld?.mockRestore();
});

it.each(["consent", "reset"])("fences %s between projection and the combined intent/episode transaction", async fault => {
  const f = await fixture();
  const original = f.s.identity.commitMonitoringEvents.bind(f.s.identity);
  let intercepted = false;
  vi.spyOn(f.s.identity, "commitMonitoringEvents").mockImplementation(async (events, apply) => {
    if (events.some(e => e.action === "scout:intent")) {
      intercepted = true;
      if (fault === "consent") await f.revoke();
      else await f.runtime.reset();
    }
    return original(events, apply);
  });
  await f.due(); await f.s.executionWorker.processNext();
  expect(intercepted).toBe(true);
  expect(counts(f)).toEqual([0, 0, 0]);
  expect((await f.s.identity.audit.listByOrganisation(owner.organisationId)).filter(e => e.action === "scout:intent")).toEqual([]);
  await expect(f.inspect()).rejects.toThrow();
  if (fault === "reset") expect(f.runtime.state.scoutRepository.get("scout-" + f.created.id)).toBeNull();
});

it("isolates immutable versions and fences a configuration changed during preparation", async () => {
  const f = await fixture();
  await f.due(); await f.s.executionWorker.processNext();
  const first = (await f.rows())[0]!;
  const original = f.s.identity.commitMonitoringEvents.bind(f.s.identity);
  let intervened = false;
  vi.spyOn(f.s.identity, "commitMonitoringEvents").mockImplementation(async (events, apply) => {
    if (!intervened && events.some(e => e.action === "scout:observe")) {
      intervened = true;
      await f.configure(1);
    }
    return original(events, apply);
  });
  await f.due(); await f.s.executionWorker.processNext();
  expect(intervened).toBe(true);
  await expect(f.s.scouts.consume(f.created.id, 1, first.trigger!.occurrenceId, first.id)).rejects.toThrow();
  await expect(f.s.scouts.consume(f.created.id, 2, first.trigger!.occurrenceId, first.id)).rejects.toThrow();
  expect(counts(f)).toEqual([1, 1, 1]);
  await f.due(); await f.s.executionWorker.processNext();
  const updated = await f.inspect();
  expect(updated.episodes.map(ep => ep.version)).toEqual([1, 2]);
  expect(updated.intents).toHaveLength(2);
  const receipt = (await f.s.triggers.inspect(owner, workspace, f.created.id, current)).data;
  await f.s.triggers.change(owner, workspace, f.created.id, "version", receipt.revision, receipt.generation, current, f.input);
  expect((await f.inspect()).status).toBe("configuration-changed");
  const recent = updated.readings[1]!.observation;
  await expect(f.s.scouts.consume(f.created.id, 2, recent.occurrenceId, recent.executionId)).rejects.toThrow();
  expect(counts(f)).toEqual([2, 2, 2]);
});

it("redelivers a terminal execution after acknowledgement loss without another graph or intent", async () => {
  const f = await fixture();
  const original = f.s.identity.commitMonitoringEvents.bind(f.s.identity);
  let lost = false;
  vi.spyOn(f.s.identity, "commitMonitoringEvents").mockImplementation(async (events, apply) => {
    const result = await original(events, apply);
    if (!lost && result && events.some(e => e.action === "scout:intent")) {
      lost = true; throw Error("lost monitoring acknowledgement");
    }
    return result;
  });
  await f.due(); await expect(f.s.executionWorker.processNext()).rejects.toThrow("lost monitoring acknowledgement");
  expect(counts(f)).toEqual([1, 1, 1]);
  await f.s.createExecutionWorker("replacement").processNext();
  expect(f.s.executionQueue.pendingCount()).toBe(0);
  expect(await f.rows()).toMatchObject([{ workerAttempts: 1, status: "succeeded" }]);
  expect(counts(f)).toEqual([1, 1, 1]);
});

it("records a late run with incompatible evidence as indeterminate against its original due window", async () => {
  const f = await fixture();
  f.advance(3_600_000); await f.s.triggers.tick(); await f.s.executionWorker.processNext();
  const state = await f.inspect();
  expect(state.readings).toMatchObject([{ observation: { window: { end: "2026-01-01T00:15:00.000Z" }, value: null },
    assessment: { verdict: "indeterminate" } }]);
  expect(counts(f)).toEqual([1, 0, 0]);
});
