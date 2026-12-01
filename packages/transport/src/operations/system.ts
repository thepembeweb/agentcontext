import { apiContract, DemoScenarioId } from "@agentcontext/contracts";
import { PlatformNotFoundError } from "@agentcontext/application";
import type { Handler, TransportDependencies, TransportRequest } from "../index";
import { executionMutationActor, invalid, parseBody } from "../validation";

export function systemOperations(deps: TransportDependencies) {
  async function mutationContext(request: TransportRequest) {
    const { actor, current } = await executionMutationActor(request, await deps.authentication());
    const lab = await deps.lab();
    await lab.authority(actor, current);
    return { actor, current, lab };
  }

  async function replace(request: TransportRequest, operation: "load" | "reset") {
    const { actor, current, lab } = await mutationContext(request);
    const pin = apiContract.resetDemo.body.safeParse(parseBody(request.body));
    if (!pin.success) return invalid();
    if (operation === "load") {
      const params = apiContract.loadDemoScenario.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const id = DemoScenarioId.safeParse(params.data.id);
      if (!id.success) throw new PlatformNotFoundError("Demo scenario not found");
      await lab.manage(actor, current, { operation, id: id.data, ...pin.data });
    } else {
      await lab.manage(actor, current, { operation, ...pin.data });
    }
    return { status: 204, body: null, cookies: { clear: true as const } };
  }

  return {
    health: async () => ({
      status: 200, body: { status: "ok", mode: deps.mode, timestamp: deps.clock.now().toISOString() }
    }),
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
  } satisfies Record<"health" | "resetDemo" | "listDemoScenarios" | "loadDemoScenario" | "changeScenarioLab", Handler>;
}
