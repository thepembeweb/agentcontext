import { apiContract, DemoScenarioId, WorkspaceParams } from "@agentcontext/contracts";
import { PlatformNotFoundError } from "@agentcontext/application";
import type { Handler, TransportDependencies } from "../index";
import { actor, invalid, parseBody } from "../validation";

export function systemOperations(deps: TransportDependencies) {
  return {
    health: async () => ({
      status: 200, body: { status: "ok", mode: deps.mode, timestamp: deps.clock.now().toISOString() }
    }),
    resetDemo: async (request) => {
      const user = await actor(request, await deps.authentication(), true);
      if (!apiContract.resetDemo.body.safeParse(parseBody(request.body)).success) return invalid();
      await deps.reset(user);
      return { status: 204, body: null, cookies: { clear: true } };
    },
    listDemoScenarios: async (request) => {
      const user = await actor(request, await deps.authentication(), false);
      return { status: 200, body: { data: await deps.listDemoScenarios(user) } };
    },
    loadDemoScenario: async (request) => {
      const user = await actor(request, await deps.authentication(), true);
      const params = WorkspaceParams.safeParse(request.params);
      if (!params.success || !apiContract.loadDemoScenario.body.safeParse(parseBody(request.body)).success) return invalid();
      const id = DemoScenarioId.safeParse(params.data.id);
      if (!id.success) throw new PlatformNotFoundError("Demo scenario not found");
      await deps.loadDemoScenario(user, id.data);
      return { status: 204, body: null, cookies: { clear: true } };
    }
  } satisfies Record<"health" | "resetDemo" | "listDemoScenarios" | "loadDemoScenario", Handler>;
}
