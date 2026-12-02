import { describe, expect, it } from "vitest";
import { apiContract, RunPageDto } from "@agentcontext/contracts";
import { demoPassword } from "@agentcontext/demo-runtime";
import { buildServer } from "./server";
import { fixture, latch, owner, workspace, knowledge } from "./graph-test-fixture";
import { simulatedGraphHandler } from "./simulated-graph";

const question = "Which service handles checkout order processing?";
describe("execution observation boundaries", () => {
  it("rechecks a prepared observation after session loss, IAM change and runtime replacement", async () => {
    const f = await fixture({ question });
    const read = () => f.state.executionService.observation(owner, workspace, f.record.id, undefined, () => session);
    let session = true;
    const sessionRead = await read();
    expect(sessionRead().events[0]?.type).toBe("queued");
    session = false;
    expect(sessionRead).toThrow();
    session = true;
    const beforeDeny = await read();
    const grant = await f.state.resourceGrants.add(owner, workspace, {
      resourceId: knowledge,
      resourceType: "agent",
      subjectType: "user",
      subjectId: owner.principalId,
      effect: "deny",
      actions: ["agent:execute"],
      expiresAt: null
    });
    expect(beforeDeny).toThrow();
    await expect(f.state.executionService.question(owner, workspace, f.record.id, () => true)).rejects.toThrow();
    await f.state.resourceGrants.remove(owner, workspace, grant.id);
    const beforeReset = await read();
    await f.runtime.reset();
    expect(beforeReset).toThrow();
    await expect(f.runtime.state.executionService.owned(owner, workspace, f.record.id)).rejects.toThrow();
  });

  it("expires an already prepared read at grant equality with no IAM mutation", async () => {
    const f = await fixture({
      question,
      principal: "user-jordan",
      configure: async (state) => {
        await state.resourceGrants.add(owner, workspace, {
          resourceId: knowledge,
          resourceType: "agent",
          subjectType: "user",
          subjectId: "user-jordan",
          effect: "allow",
          actions: ["agent:execute"],
          expiresAt: "2026-01-01T00:00:01.000Z"
        });
      }
    });
    const read = await f.state.executionService.observation(f.actor, workspace, f.record.id, undefined, () => true);
    f.advance(999);
    expect(read().events.at(-1)?.type).toBe("queued");
    f.advance(1);
    expect(read).toThrow();
  });

  it("recovers the original submission after configuration changes without re-admitting or re-pinning", async () => {
    const f = await fixture({ question });
    const cmd = { agentProfileId: knowledge, knowledgeQuestion: { question }, idempotencyKey: "retry" };
    const service = f.state.executionService;
    const first = await service.create(owner, workspace, cmd, async () => () => true);
    const profile = await f.state.compositionRepository.findProfile(workspace, knowledge);
    const v = await f.state.compositionRepository.findProfileVersion(knowledge, profile!.currentVersionId!);
    expect(
      await f.state.compositionRepository.appendVersion({ ...v!, id: knowledge + "-updated", version: v!.version + 1 }, v!.id)
    ).toBe("updated");
    const forbidden = async () => {
      throw new Error("New start unavailable");
    };
    const retry = await service.create(owner, workspace, cmd, forbidden);
    expect(retry.id).toBe(first.id);
    expect(retry.compositionSnapshot).toEqual(first.compositionSnapshot);
    await expect(service.create(owner, workspace, { ...cmd, idempotencyKey: "another" }, forbidden)).rejects.toThrow(
      "New start unavailable"
    );
    await expect(
      service.create(owner, workspace, { ...cmd, knowledgeQuestion: { question: "Different input" } }, forbidden)
    ).rejects.toThrow("already in use");
  });

  it("streams real committed events, resumes after disconnect, stops on logout and confirms running cancellation", async () => {
    const claimed = latch(),
      release = latch();
    const clock = { now: () => new Date("2026-01-01T00:00:00Z") };
    const app = buildServer(clock, {
      bootstrapOwner: null,
      executionHandlerFactory: (catalog, tools) => {
        const handler = simulatedGraphHandler(clock, catalog, tools);
        return {
          execute: async (run) => {
            claimed.open();
            await release.wait;
            return handler.execute(run);
          }
        };
      }
    });
    const url = await app.listen({ port: 0, host: "127.0.0.1" });
    const login = async (name: string) => {
      const r = await app.inject({
        method: "POST",
        url: apiContract.login.path,
        payload: { email: name + "@example.test", password: demoPassword }
      });
      expect(r.statusCode).toBe(200);
      return {
        cookie: r.cookies.map((c) => c.name + "=" + c.value).join("; "),
        "x-csrf-token": r.cookies.find((c) => c.name === "agentcontext_csrf")!.value
      };
    };
    const active = new AbortController();
    try {
      const admin = await login("olivia");
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/demo/scenarios/knowledge-assistant/load",
            headers: admin,
            payload: {expectedGeneration:1,expectedRevision:0}
          })
        ).statusCode
      ).toBe(204);
      const user = await login("daniel");
      const base = "/api/v1/workspaces/" + workspace + "/agent-executions";
      const accepted = await app.inject({
        method: "POST",
        url: base,
        headers: user,
        payload: { agentProfileId: knowledge, knowledgeQuestion: { question }, idempotencyKey: "live" }
      });
      const run = apiContract.startAgentRun.responses[202].parse(accepted.json()).data;
      expect(run.status).toBe("queued");
      const traced = await app.inject({ method: "GET", url: base + "/" + run.id + "/trace", headers: user });
      expect(traced.statusCode).toBe(200);
      expect(apiContract.readExecutionTrace.responses[200].parse(traced.json()).data).toMatchObject({ executionId: run.id, generation: run.simulationGeneration });
      expect((await app.inject({ method: "GET", url: base + "/" + run.id + "/trace?after=other", headers: user })).statusCode).toBe(400);
      await claimed.wait;
      const path = base + "/" + run.id + "/events";
      const get = (headers: Record<string, string>, signal?: AbortSignal) =>
        fetch(url + path, { headers: { accept: "text/event-stream", ...headers }, ...(signal && { signal }) });
      expect((await get({})).status).toBe(401);
      const first = await get(user, active.signal);
      expect(first.headers.get("content-type")).toContain("text/event-stream");
      const reader = first.body!.getReader();
      const frame = new TextDecoder().decode((await reader.read()).value);
      const page = RunPageDto.parse(
        JSON.parse(
          frame
            .split("\n")
            .find((l) => l.startsWith("data: "))!
            .slice(6)
        )
      );
      expect(page.events.map((e) => e.type)).toContain("running");
      expect(frame).not.toContain(question);
      active.abort();
      await reader.cancel().catch(() => {});
      const cursor = page.events.at(-1)!.eventId;
      const resumed = await get({ ...user, "Last-Event-ID": cursor });
      expect(resumed.status).toBe(200);
      expect(
        (await app.inject({ method: "POST", url: apiContract.logout.path, headers: user, payload: {} })).statusCode
      ).toBe(204);
      const remaining = await resumed.text();
      expect(remaining).toContain("event: unavailable");
      expect(remaining).not.toContain(question);
      expect((await get(user)).status).toBe(401);
      const again = await login("daniel");
      const cancel = () => app.inject({ method: "POST", url: base + "/" + run.id + "/cancel", headers: again, payload: {} });
      const pending = (await cancel()).json().data;
      expect(pending.status).toBe("running");
      expect(pending.cancellationRequestedAt).not.toBeNull();
      await cancel();
      release.open();
      const tail = await (await get({ ...again, "Last-Event-ID": cursor })).text();
      expect(tail).toContain('"type":"cancelled"');
      expect(tail.match(/"type":"cancellation-requested"/g)).toHaveLength(1);
      expect(tail).not.toContain('"type":"succeeded"');
      expect((await cancel()).json().data.status).toBe("cancelled");
    } finally {
      active.abort();
      release.open();
      await app.close();
    }
  }, 20000);
});
