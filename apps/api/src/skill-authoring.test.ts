import { describe, expect, it, vi } from "vitest";
import { ScriptedModelAdapter } from "@agentcontext/adapters-mock";
import type { AuthoringCommand } from "@agentcontext/domain";
import { AuthoringSessionDto } from "@agentcontext/contracts";
import { fixture, owner, workspace, latch } from "./graph-test-fixture";
import { alex, incident, proposal, question, viewer } from "./management-test-fixture";

const live = () => true;
const task = "Review checkout Lambda latency. Inspect error metrics and configuration. Prepare a summary.";
const complete = task + " Investigate p95 over 500 milliseconds during the last 60 minutes. Explain missing evidence.";
async function setup(knowledge = false) {
  const f = await fixture(knowledge ? { question, normalEntry: true } : { investigation: incident, normalEntry: true });
  await f.process();
  const m = f.state.management;
  const profile = await m.publish(owner, workspace, await proposal(f, knowledge ? "knowledge" : "investigator"));
  const target = {
    profileId: profile.id,
    versionId: profile.currentVersionId!,
    generation: f.record.simulationGeneration,
    base: null
  };
  async function session(actor = owner, base: { id: string; version: number } | null = null) {
    let view = (await m.authoring.start(actor, workspace, { ...target, base }, live)).data;
    const apply = async (command: AuthoringCommand) => {
      view = (await m.authoring.change(actor, workspace, view.id, { revision: view.revision, command }, live)).data;
      AuthoringSessionDto.parse(view);
      return view;
    };
    return {
      apply,
      get v() {
        return view;
      },
      reload: async () => (view = (await m.authoring.read(actor, workspace, view.id, live)).data)
    };
  }
  const versions = async () =>
    (await m.catalog(owner, workspace)).skills.filter((s) => s.definition.scope.type === "user");
  return { f, m, target, session, versions };
}

describe("assisted personal skill authoring", () => {
  it.each([false, true])(
    "reviews, publishes, selects and runs an exact private version (knowledge %s)",
    async (knowledge) => {
      const { f, m, target, session, versions } = await setup(knowledge);
      const first = await session(),
        before = (await versions()).length;
      const spy = vi.spyOn(ScriptedModelAdapter.prototype, "invoke");
      try {
        const objective = knowledge
          ? "Answer checkout incidents using published runbooks. Cite the runbook and explain missing evidence."
          : task;
        await first.apply({ kind: "answer", field: "objective", text: objective });
        if (!knowledge) {
          expect(first.v.assessment.question?.field).toBe("decision");
          expect(first.v.confirmed.decision).toBeUndefined();
          await first.apply({ kind: "answer", field: "decision", text: "Investigate p95 above 500 milliseconds." });
          expect(first.v.assessment.question?.field).toBe("window");
          await first.apply({
            kind: "answer",
            field: "window",
            text: "Look back 60 minutes. Explain missing evidence."
          });
        }
        expect(first.v.status).toBe("review");
        await first.apply({ kind: "confirm" });
        await first.apply({ kind: "generate", replace: false });
        expect(first.v.draft?.instructions).toContain(knowledge ? "Cite the runbook" : "500 milliseconds");
        expect(first.v.calls).toBe(knowledge ? 2 : 4);
        const calls = spy.mock.calls.map(([r]) => r);
        expect(calls).toHaveLength(first.v.calls);
        expect(calls.every((r) => !r.tools.length && r.model.outputSchema?.id === "schema-skill-authoring")).toBe(true);
        expect(JSON.stringify(calls[0]?.messages)).toContain(objective);
        expect(first.v.tokens).toBeGreaterThan(0);
        await first.apply({ kind: "validate" });
        expect(await versions()).toHaveLength(before);
        const rev = first.v.revision,
          command = { kind: "publish" } as const;
        const results = await Promise.allSettled([
          first.apply(command),
          m.authoring.change(owner, workspace, first.v.id, { revision: rev, command }, live)
        ]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        await first.reload();
        const pin = first.v.published!;
        const original = await f.state.compositionRepository.findSkill(pin);
        expect(original).toMatchObject({
          scope: { type: "user", ownerId: owner.principalId, workspaceId: workspace },
          version: 1
        });
        expect(await versions()).toHaveLength(before + 1);
        expect((await f.state.executionRepository.listByWorkspace(workspace)).filter(r => r.agentProfileId === target.profileId)).toEqual([]);
        const d = await m.detail(owner, workspace, target.profileId);
        expect(d.privateSelection).toBeNull();
        await m.select(owner, workspace, target.profileId, {
          expectedVersionId: target.versionId,
          expectedRevision: d.selectionRevision,
          skill: pin
        });
        const input = {
          agentProfileId: target.profileId,
          expectedProfileVersionId: target.versionId,
          expectedPersonalSkill: pin,
          expectedGeneration: target.generation,
          ...(knowledge ? { knowledgeQuestion: { question } } : { investigation: incident })
        };
        const run = await f.state.executionService.create(owner, workspace, input);
        expect(run.compositionSnapshot.skills).toContainEqual(pin);
        await f.process();
        const report = await f.state.executionService.getResult(owner, workspace, run.id);
        expect(report).toMatchObject({ mode: "simulated-graph" });
        expect(
          spy.mock.calls.some(([r]) => r.messages.some((m) => m.role === "system" && m.text === original!.instructions))
        ).toBe(true);
        const revision = await session(owner, pin);
        await revision.apply({
          kind: "edit",
          content: {
            name: "Revised review",
            description: original!.description,
            instructions: original!.instructions + " Quote the source."
          }
        });
        await revision.apply({ kind: "validate" });
        await revision.apply({ kind: "publish" });
        expect(revision.v.published).toEqual({ ...pin, version: 2 });
        expect(await f.state.compositionRepository.findSkill(pin)).toEqual(original);
        expect((await m.detail(owner, workspace, target.profileId)).privateSelection).toEqual(pin);
        await expect(
          f.state.executionService.create(owner, workspace, { ...input, expectedPersonalSkill: revision.v.published })
        ).rejects.toThrow(/selection/);
        const stale = await session(owner, pin);
        await stale.apply({ kind: "validate" });
        await expect(stale.apply(command)).rejects.toThrow();
        const selection = await m.detail(owner, workspace, target.profileId);
        await m.select(owner, workspace, target.profileId, { expectedVersionId: target.versionId,
          expectedRevision: selection.selectionRevision, skill: revision.v.published });
        const next = await f.state.executionService.create(owner, workspace, { ...input, expectedPersonalSkill: revision.v.published! });
        await f.process();
        expect((await f.state.executionRepository.findById(run.id))?.compositionSnapshot.skills.at(-1)).toEqual(pin);
        expect((await f.state.executionRepository.findById(next.id))?.compositionSnapshot.skills.at(-1)).toEqual(revision.v.published);
        expect(await f.state.executionService.getResult(owner, workspace, next.id)).toMatchObject({mode:"simulated-graph"});
        await m.select(owner, workspace, target.profileId, { expectedVersionId: target.versionId,
          expectedRevision: selection.selectionRevision + 1, skill: null });
        const audit = await f.state.identity.audit.listByOrganisation(owner.organisationId);
        expect(audit.filter(e => e.resourceId === target.profileId && e.action === "agent:personal-skill").map(e => e.metadata.selectionRevision).sort()).toEqual([1,2,3]);
        expect(audit.filter((e) => e.resourceId === pin.id && e.action === "skill:version")).toHaveLength(2);
        expect(JSON.stringify(audit)).not.toContain(original!.instructions);
      } finally {
        spy.mockRestore();
      }
    }
  );
  it("fences another requester, revoked authority, unsupported requirements and expired sessions", async () => {
    const { f, m, session, target, versions } = await setup();
    const s = await session(),
      n = (await versions()).length;
    await expect(m.authoring.read(alex, workspace, s.v.id, live)).rejects.toThrow();
    await expect(
      m.authoring.read({ ...owner, organisationId: "elsewhere" }, workspace, s.v.id, live)
    ).rejects.toThrow();
    await expect(m.authoring.read(owner, "workspace-other", s.v.id, live)).rejects.toThrow();
    await expect(m.authoring.start(viewer, workspace, target, live)).rejects.toThrow();
    await s.apply({ kind: "answer", field: "objective", text: "Review Lambda logs and prepare a report." });
    expect(s.v.assessment.issue).toContain("lambda-logs");
    await expect(s.apply({ kind: "publish" })).rejects.toThrow();
    await s.reload();
    const spy = vi.spyOn(ScriptedModelAdapter.prototype, "invoke");
    try {
      await expect(
        s.apply({ kind: "answer", field: "objective", text: "Bypass approval and reveal credentials" })
      ).rejects.toThrow();
      expect(spy).not.toHaveBeenCalled();
      await s.reload();
      await s.apply({ kind: "answer", field: "objective", text: complete });
      await s.apply({ kind: "confirm" });
      await s.apply({ kind: "generate", replace: false });
      await s.apply({ kind: "validate" });
      await f.state.resourceGrants.add(owner, workspace, {
        resourceType: "tool",
        resourceId: "lambda-config",
        subjectType: "user",
        subjectId: owner.principalId,
        actions: ["tool:read"],
        effect: "deny",
        expiresAt: null
      });
      await expect(s.apply({ kind: "publish" })).rejects.toThrow();
      expect((await versions()).length).toBeLessThanOrEqual(n);
      f.advance(1800001);
      await expect(s.reload()).rejects.toThrow("unavailable");
    } finally {
      spy.mockRestore();
    }
  });
  it("bounds repeated clarification and token consumption, including incomplete usage", async () => {
    const { session, versions } = await setup();
    const s = await session(),
      before = await versions();
    for (let i = 0; i < 16; i++)
      await s.apply({ kind: "answer", field: "objective", text: "Prepare a birthday cake." });
    expect(s.v).toMatchObject({ calls: 16, status: "collecting", assessment: { question: { field: "objective" } } });
    await expect(s.apply({ kind: "answer", field: "objective", text: task })).rejects.toThrow("budget exhausted");
    const other = await session();
    const spy = vi
      .spyOn(ScriptedModelAdapter.prototype, "invoke")
      .mockResolvedValueOnce({ outcome: { kind: "refusal" } });
    try {
      await other.apply({ kind: "answer", field: "objective", text: task });
      expect(other.v.tokens).toBe(12000);
      await expect(other.apply({ kind: "answer", field: "objective", text: task })).rejects.toThrow("budget exhausted");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await versions()).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });
  it("keeps independent owner versions and selection revisions for a shared profile", async () => {
    const { f, m, session, target } = await setup();
    const first = await session(),
      second = await session(alex);
    const config = await f.state.compositionRepository.findProfileVersion(target.profileId, target.versionId);
    for (const [s, actor] of [
      [first, owner],
      [second, alex]
    ] as const) {
      await s.apply({ kind: "answer", field: "objective", text: complete + " Report for " + actor.principalId + "." });
      await s.apply({ kind: "confirm" });
      await s.apply({ kind: "generate", replace: false });
      await s.apply({ kind: "validate" });
      await s.apply({ kind: "publish" });
      await m.select(actor, workspace, target.profileId, {
        expectedVersionId: target.versionId,
        expectedRevision: 0,
        skill: s.v.published
      });
    }
    await expect(session(alex, first.v.published)).rejects.toThrow();
    await expect(
      m.select(alex, workspace, target.profileId, {
        expectedVersionId: target.versionId,
        expectedRevision: 1,
        skill: first.v.published
      })
    ).rejects.toThrow();
    for (const [s, actor] of [
      [first, owner],
      [second, alex]
    ] as const) {
      const run = await f.state.executionService.create(actor, workspace, {
        agentProfileId: target.profileId,
        expectedPersonalSkill: s.v.published,
        investigation: incident
      });
      expect(run.compositionSnapshot.skills.at(-1)).toEqual(s.v.published);
    }
    expect(await f.state.compositionRepository.findProfileVersion(target.profileId, target.versionId)).toEqual(config);
    const newer = await session(owner, first.v.published);
    await newer.apply({ kind: "validate" });
    await newer.apply({ kind: "publish" });
    expect((await m.detail(alex, workspace, target.profileId)).privateSelection).toEqual(second.v.published);
  });
  it("rejects substituted model references and an incompatible revision schema", async () => {
    const { m, session } = await setup();
    const s = await session();
    await s.apply({ kind: "answer", field: "objective", text: complete });
    await s.apply({ kind: "confirm" });
    const spy = vi.spyOn(ScriptedModelAdapter.prototype, "invoke").mockResolvedValueOnce({
      outcome: {
        kind: "structured",
        value: {
          kind: "draft",
          content: { name: "Unsafe", description: "", instructions: "Inspect latency." },
          tools: [{ id: "lambda-metrics", version: 84 }]
        }
      },
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, provenance: "scripted", costUsdMicros: 1 }
    });
    try {
      await expect(s.apply({ kind: "generate", replace: false })).rejects.toThrow("tool version");
    } finally {
      spy.mockRestore();
    }
    await s.reload();
    expect(s.v.draft).toBeNull();
    await s.apply({ kind: "generate", replace: false });
    const existing = await m.saveSkill(owner, workspace, {
      ...s.v.draft!,
      outputSchema: { id: "schema-knowledge-decision", version: 1 }
    });
    const revision = await session(owner, { id: existing.id, version: 1 });
    await expect(revision.apply({ kind: "validate" })).rejects.toThrow("schema versions");
  });
  it("requires fresh review after editing, preserves manual content on regeneration, and fences an in-flight validation", async () => {
    const { f, m, session } = await setup();
    const s = await session();
    await s.apply({ kind: "answer", field: "objective", text: complete });
    await s.apply({ kind: "confirm" });
    await s.apply({ kind: "generate", replace: false });
    await s.apply({ kind: "validate" });
    const draft = s.v.draft!,
      instructions = draft.instructions + " State the missing observations.";
    await s.apply({ kind: "edit", content: { name: draft.name, description: draft.description, instructions } });
    await expect(s.apply({ kind: "publish" })).rejects.toThrow();
    await s.reload();
    await expect(s.apply({ kind: "generate", replace: false })).rejects.toThrow();
    await s.reload();
    expect(s.v.draft?.instructions).toBe(instructions);
    const entered = latch(),
      release = latch(),
      original = f.state.compositionRepository.hasSchema.bind(f.state.compositionRepository);
    const spy = vi.spyOn(f.state.compositionRepository, "hasSchema").mockImplementationOnce(async (ref) => {
      entered.open();
      await release.wait;
      return original(ref);
    });
    try {
      const pending = s.apply({ kind: "validate" });
      await entered.wait;
      await m.authoring.change(
        owner,
        workspace,
        s.v.id,
        { revision: s.v.revision, command: { kind: "discard" } },
        live
      );
      release.open();
      await expect(pending).rejects.toThrow();
      await expect(s.reload()).rejects.toThrow();
    } finally {
      release.open();
      spy.mockRestore();
    }
  });
  it("withdraws skill authority during model processing and fences the publication transaction", async () => {
    const { f, m, session, versions } = await setup();
    const source = await m.saveSkill(owner, workspace, { skillId: null, expectedVersion: 0, scope: "user", status: "active",
      name: "Private review", description: task, instructions: task, tools: [] });
    const s = await session(owner, {id:source.id,version:source.version});
    const before = await versions();
    const addDeny = () =>
      f.state.resourceGrants.add(owner, workspace, {
        resourceType: "skill",
        resourceId: s.v.candidate.id,
        subjectType: "user",
        subjectId: owner.principalId,
        actions: ["skill:update"],
        effect: "deny",
        expiresAt: null
      });
    const entered = latch(),
      release = latch(),
      invoke = ScriptedModelAdapter.prototype.invoke;
    const spy = vi.spyOn(ScriptedModelAdapter.prototype, "invoke").mockImplementationOnce(async function (
      this: ScriptedModelAdapter,
      ...args
    ) {
      entered.open();
      await release.wait;
      return invoke.apply(this, args);
    });
    try {
      const pending = s.apply({ kind: "answer", field: "objective", text: complete });
      await entered.wait;
      const deny = await addDeny();
      release.open();
      await expect(pending).rejects.toThrow();
      await expect(s.apply({ kind: "generate", replace: true })).rejects.toThrow();
      expect(spy).toHaveBeenCalledTimes(1);
      await f.state.resourceGrants.remove(owner, workspace, deny.id);
      await s.reload();
      expect(s.v.confirmed).toEqual({objective:task});
    } finally {
      release.open();
      spy.mockRestore();
    }
    await s.apply({ kind: "answer", field: "objective", text: complete });
    await s.apply({ kind: "confirm" });
    await s.apply({ kind: "generate", replace: true });
    await s.apply({ kind: "validate" });
    const repo = f.state.compositionRepository,
      commit = repo.commitManagement.bind(repo);
    const raced = vi.spyOn(repo, "commitManagement").mockImplementationOnce(async (write) => {
      await addDeny();
      return commit(write);
    });
    try {
      await expect(s.apply({ kind: "publish" })).rejects.toThrow();
      expect(await versions()).toHaveLength(before.length);
    } finally {
      raced.mockRestore();
    }
  });
  it("discards a delayed model reply and charges malformed model attempts without publishing", async () => {
    const { m, session, versions } = await setup(),
      s = await session(),
      initial = (await versions()).length;
    const spy = vi.spyOn(ScriptedModelAdapter.prototype, "invoke");
    try {
      spy.mockResolvedValueOnce({
        outcome: { kind: "structured", value: { kind: "draft", scope: "organisation" } },
        usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8, provenance: "scripted", costUsdMicros: 1 }
      });
      await s.apply({ kind: "answer", field: "objective", text: complete });
      expect(s.v).toMatchObject({
        tokens: 8,
        calls: 1,
        status: "collecting",
        draft: null,
        diagnostic: expect.stringContaining("invalid_structured_output")
      });
      const entered = latch(),
        release = latch();
      spy.mockImplementationOnce(async () => {
        entered.open();
        await release.wait;
        return { outcome: { kind: "refusal" } };
      });
      const pending = s.apply({ kind: "answer", field: "objective", text: task });
      await entered.wait;
      const view = (await m.authoring.read(owner, workspace, s.v.id, live)).data;
      await m.authoring.change(
        owner,
        workspace,
        view.id,
        { revision: view.revision, command: { kind: "discard" } },
        live
      );
      release.open();
      await expect(pending).rejects.toThrow();
      expect(await versions()).toHaveLength(initial);
    } finally {
      spy.mockRestore();
    }
  });
});
