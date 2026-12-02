import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManagementService, AuditService, AuthenticationService } from "@agentcontext/application";
import { ExecutionCancellationRegistry } from "@agentcontext/application/execution";
import { InMemoryExecutionQueue, InMemoryExecutionRepository } from "@agentcontext/adapters-mock/execution";
import { apiContract } from "@agentcontext/contracts";
import { demoPassword } from "@agentcontext/demo-runtime";
import { buildServer } from "./server";
import { knowledge, latch, workspace } from "./graph-test-fixture";
import { simulatedGraphHandler } from "./simulated-graph";

const base = "/api/v1/workspaces/" + workspace + "/agent-executions";
const input = {
  agentProfileId: knowledge,
  idempotencyKey: "one-question",
  knowledgeQuestion: { question: "Which service handles checkout order processing?" }
};
type Headers = { cookie: string; "x-csrf-token": string };
describe("session-bound execution mutations", () => {
  let app: ReturnType<typeof buildServer>, member: Headers, admin: Headers;
  let now: number, expires: number;
  let initiatingSession: { authentication: AuthenticationService; token: string };
  let claimed: ReturnType<typeof latch>, resume: ReturnType<typeof latch>;
  const post = (url: string, headers: Headers, payload: object = {}) => app.inject({ method: "POST", url, headers, payload });
  const start = (headers = member) => post(base, headers, input);
  const history = async (headers: Headers) => (await app.inject({ url: base, headers })).json().data.runs;
  const login = async (name: string) => {
    const result = await post(
      apiContract.login.path,
      { cookie: "", "x-csrf-token": "" },
      { email: name + "@example.test", password: demoPassword }
    );
    expect(result.statusCode).toBe(200);
    return {
      cookie: result.cookies.map((c) => c.name + "=" + c.value).join("; "),
      "x-csrf-token": result.cookies.find((c) => c.name === "agentcontext_csrf")!.value
    };
  };
  const logout = () => initiatingSession.authentication.logout(initiatingSession.token, member["x-csrf-token"], "revoke");
  beforeEach(async () => {
    now = Date.parse("2026-01-01T00:00:00Z");
    expires = now + 8 * 3600000;
    claimed = latch();
    resume = latch();
    const clock = { now: () => new Date(now) };
    app = buildServer(clock, {
      bootstrapOwner: null,
      executionHandlerFactory: (catalog, tools) => {
        const handler = simulatedGraphHandler(clock, catalog, tools);
        return {
          execute: async (run) => {
            claimed.open();
            await resume.wait;
            return handler.execute(run);
          }
        };
      }
    });
    admin = await login("olivia");
    expect((await post("/api/v1/demo/scenarios/knowledge-assistant/load", admin, {expectedGeneration:1,expectedRevision:0})).statusCode).toBe(204);
    admin = await login("olivia");
    member = await login("daniel");
    const original = AuthenticationService.prototype.mutationSession;
    vi.spyOn(AuthenticationService.prototype, "mutationSession").mockImplementation(function (
      this: AuthenticationService,
      token,
      csrf
    ) {
      initiatingSession = { authentication: this, token };
      return original.call(this, token, csrf);
    });
  });
  afterEach(async () => {
    resume.open();
    await app.close();
    vi.restoreAllMocks();
  });

  it.each(["logout", "credential rotation", "expiry"] as const)(
    "rejects %s during preparation without creating, enqueuing or auditing a run",
    async (fault) => {
      const prepared = latch(),
        release = latch();
      const admission = AgentManagementService.prototype.executionAdmission;
      vi.spyOn(AgentManagementService.prototype, "executionAdmission").mockImplementationOnce(async function (
        this: AgentManagementService,
        ...args
      ) {
        const guard = await admission.apply(this, args);
        prepared.open();
        await release.wait;
        return guard;
      });
      const enqueue = vi.spyOn(InMemoryExecutionQueue.prototype, "enqueue"),
        audit = vi.spyOn(AuditService.prototype, "record");
      let storedRuns!: () => ReturnType<InMemoryExecutionRepository["listByWorkspace"]>;
      const create = InMemoryExecutionRepository.prototype.create;
      vi.spyOn(InMemoryExecutionRepository.prototype, "create").mockImplementationOnce(function (
        this: InMemoryExecutionRepository,
        ...args
      ) {
        storedRuns = () => this.listByWorkspace(workspace);
        if (fault === "expiry") now = expires;
        return create.apply(this, args);
      });
      const pending = start().then((r) => r);
      try {
        await prepared.wait;
        if (fault === "logout") await logout();
        if (fault === "credential rotation")
          await initiatingSession.authentication.changePassword(
            initiatingSession.token,
            member["x-csrf-token"],
            demoPassword,
            "Synthetic-next-password-2026!",
            "rotate"
          );
      } finally {
        release.open();
      }
      const r = await pending;
      expect(r.statusCode).toBe(401);
      expect(r.json()).not.toHaveProperty("data");
      expect(enqueue).not.toHaveBeenCalled();
      expect(audit.mock.calls.filter(([event]) => event.action === "execution:create")).toHaveLength(0);
      expect(await storedRuns()).toEqual([]);
    }
  );

  it("rejects an invalid CSRF token before preparation", async () => {
    const admission = vi.spyOn(AgentManagementService.prototype, "executionAdmission");
    expect((await start({ ...member, "x-csrf-token": "incorrect" })).statusCode).toBe(403);
    expect(admission).not.toHaveBeenCalled();
  });

  it("finishes accepted work after logout during publication and recovers it with a new session", async () => {
    const enqueue = InMemoryExecutionQueue.prototype.enqueue;
    vi.spyOn(InMemoryExecutionQueue.prototype, "enqueue").mockImplementationOnce(async function (
      this: InMemoryExecutionQueue,
      message
    ) {
      await enqueue.call(this, message);
      await logout();
    });
    const first = await start();
    expect(first.statusCode).toBe(401);
    expect(first.json()).not.toHaveProperty("data");
    await claimed.wait;
    expect((await app.inject({ url: base, headers: member })).statusCode).toBe(401);
    resume.open();
    const fresh = await login("daniel");
    await expect.poll(async () => (await history(fresh))[0]?.status).toBe("succeeded");
    const rows = await history(fresh);
    const recovered = await start(fresh);
    expect(recovered.statusCode).toBe(202);
    expect(recovered.json().data.id).toBe(rows[0].id);
    expect(await history(fresh)).toHaveLength(1);
  });

  it("fences idempotency lookup at the read boundary before revealing the original receipt", async () => {
    const accepted = await start();
    expect(accepted.statusCode).toBe(202);
    await claimed.wait;
    const find = InMemoryExecutionRepository.prototype.findStart;
    vi.spyOn(InMemoryExecutionRepository.prototype, "findStart").mockImplementationOnce(function (
      this: InMemoryExecutionRepository,
      ...args
    ) {
      now = expires;
      return find.apply(this, args);
    });
    const again = await start();
    expect(again.statusCode).toBe(401);
    expect(again.json()).not.toHaveProperty("data");
    expect((await history(await login("daniel"))).map((r: { id: string }) => r.id)).toEqual([accepted.json().data.id]);
  });

  it.each(["logout", "expiry", "stale-revision retry"] as const)(
    "leaves the running lifecycle, journal and signal unchanged on cancellation %s",
    async (fault) => {
      const accepted = await start(),
        id = accepted.json().data.id;
      await claimed.wait;
      const before = (await app.inject({ url: base + "/" + id + "/events", headers: member })).json().data;
      const registry = vi.spyOn(ExecutionCancellationRegistry.prototype, "request");
      const original = InMemoryExecutionRepository.prototype.requestCancellation;
      const mutation = vi
        .spyOn(InMemoryExecutionRepository.prototype, "requestCancellation")
        .mockImplementationOnce(async function (this: InMemoryExecutionRepository, command) {
          if (fault === "expiry") now = expires;
          else await logout();
          if (fault === "stale-revision retry") return { status: "stale" };
          return original.call(this, command);
        });
      const rejected = await post(base + "/" + id + "/cancel", member);
      expect(rejected.statusCode).toBe(401);
      expect(rejected.json()).not.toHaveProperty("data");
      expect(mutation).toHaveBeenCalledTimes(1);
      expect(registry).not.toHaveBeenCalled();
      const fresh = await login("daniel");
      const after = (await app.inject({ url: base + "/" + id + "/events", headers: fresh })).json().data;
      expect(after).toEqual(before);
    }
  );
  it("withholds the receipt on logout after accepted cancellation and preserves its signal and event", async () => {
    const accepted = await start(),
      id = accepted.json().data.id;
    await claimed.wait;
    const record = AuditService.prototype.record;
    vi.spyOn(AuditService.prototype, "record").mockImplementation(async function (this: AuditService, input) {
      const result = await record.call(this, input);
      if (input.action === "execution:cancel") await logout();
      return result;
    });
    const r = await post(base + "/" + id + "/cancel", member);
    expect(r.statusCode).toBe(401);
    expect(r.json()).not.toHaveProperty("data");
    const fresh = await login("daniel");
    const page = (await app.inject({ url: base + "/" + id + "/events", headers: fresh })).json().data;
    expect(page.events.filter((e: { type: string }) => e.type === "cancellation-requested")).toHaveLength(1);
    resume.open();
    await expect.poll(async () => (await history(fresh))[0]?.status).toBe("cancelled");
  });
  it("rejects a legacy protected start when its authenticated generation is replaced during preparation", async () => {
    const prepared = latch(),
      release = latch(),
      create = InMemoryExecutionRepository.prototype.create;
    vi.spyOn(InMemoryExecutionRepository.prototype, "create").mockImplementationOnce(async function (
      this: InMemoryExecutionRepository,
      ...args
    ) {
      prepared.open();
      await release.wait;
      return create.apply(this, args);
    });
    const legacy = apiContract.startKnowledgeQuestion.path.replace(":id", workspace);
    const r = post(legacy, member, input).then((result) => result);
    try {
      await prepared.wait;
      expect((await post("/api/v1/demo/scenarios/knowledge-assistant/load", admin, {expectedGeneration:2,expectedRevision:1})).statusCode).toBe(204);
    } finally {
      release.open();
    }
    expect([401, 409]).toContain((await r).statusCode);
    expect(await history(await login("daniel"))).toEqual([]);
  });
});
