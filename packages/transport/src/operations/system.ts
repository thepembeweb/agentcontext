import { apiContract, DemoScenarioId } from "@agentcontext/contracts";
import { PlatformNotFoundError } from "@agentcontext/application";
import type { Handler, TransportDependencies, TransportRequest } from "../index";
import { executionMutationActor, invalid, parseBody } from "../validation";

function scenarioId(request: TransportRequest) {
  const params = apiContract.loadDemoScenario.pathParams.safeParse(request.params);
  if (!params.success) return invalid();
  const id = DemoScenarioId.safeParse(params.data.id);
  if (!id.success) throw new PlatformNotFoundError("Demo scenario not found");
  return id.data;
}

export function systemOperations(deps: TransportDependencies) {
  async function mutationContext(request: TransportRequest) {
    const { actor, current } = await executionMutationActor(request, await deps.authentication());
    const lab = await deps.lab();
    await lab.authority(actor, current);
    return { actor, current, lab };
  }

  async function replace(request: TransportRequest, operation: "load" | "reset") {
    const { actor, current, lab } = await mutationContext(request);
    const command = operation === "load" ? { operation, id: scenarioId(request) } as const : { operation } as const;
    const pin = apiContract.resetDemo.body.safeParse(parseBody(request.body));
    if (!pin.success) return invalid();
    await lab.manage(actor, current, { ...command, ...pin.data });
    // Generation replacement invalidates the session. A late receipt must preserve a newer login cookie.
    return { status: 204, body: null };
  }

  return {
    health: async () => ({
      status: 200, body: { status: "ok", mode: deps.mode, timestamp: deps.clock.now().toISOString(),
        ...(deps.qaEnvironment && { qa: deps.qaEnvironment }) }
    }),
    getQaFixtureContext: async request => {
      if (!deps.qaEnvironment || !deps.qaFixtureContext) throw new PlatformNotFoundError("QA fixture context unavailable");
      const { user, current } = await (await deps.authentication()).observationSession(request.sessionToken ?? "");
      const data = deps.qaFixtureContext();
      if (!data) throw new PlatformNotFoundError("QA fixture context unavailable");
      const lab = await deps.lab();
      return { status: 200, body: { data: { ...data, actorId: user.id } }, sessionCurrent: current,
        policyCurrent: () => lab.controlRevision() === data.revision };
    },
    resetDemo: request => replace(request, "reset"),
    loadDemoScenario: request => replace(request, "load"),
    listDemoScenarios: async request => {
      const { user, current } = await (await deps.authentication()).observationSession(request.sessionToken ?? "");
      const lab = await deps.lab();
      const actor = { principalId: user.id, organisationId: user.organisationId, requestId: request.requestId };
      const permitted = await lab.authority(actor, current);
      const data = lab.inspect();
      return { status: 200, body: { data }, sessionCurrent: current,
        policyCurrent: () => permitted() && lab.controlRevision() === data.revision };
    },
    changeScenarioLab: async request => {
      const { actor, current, lab } = await mutationContext(request);
      const input = apiContract.changeScenarioLab.body.safeParse(parseBody(request.body));
      if (!input.success) return invalid();
      const data = await lab.manage(actor, current, input.data);
      const permitted = await lab.authority(actor, current);
      return { status: 200, body: { data }, sessionCurrent: current,
        policyCurrent: () => permitted() && lab.controlRevision() === data.revision };
    }
  } satisfies Record<"health" | "getQaFixtureContext" | "resetDemo" | "listDemoScenarios" | "loadDemoScenario" | "changeScenarioLab", Handler>;
}
