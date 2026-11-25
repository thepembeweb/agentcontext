import { apiContract } from "@agentcontext/contracts";
import type { Clock } from "@agentcontext/ports";
import type { Handler } from "../index";
import { invalid, parseBody, principal, RequestError } from "../validation";

export function systemOperations(clock: Clock, mode: "mock" | "simulated", reset: () => Promise<void>) {
  return {
    health: async () => ({
      status: 200, body: { status: "ok", mode, timestamp: clock.now().toISOString() }
    }),
    resetDemo: async (request) => {
      const user = principal(request);
      if (user !== "owner") throw new RequestError(403, "FORBIDDEN", "Only the demo owner can reset the scenario");
      if (!apiContract.resetDemo.body.safeParse(parseBody(request.body)).success) return invalid();
      await reset();
      return { status: 204, body: null };
    }
  } satisfies Record<"health" | "resetDemo", Handler>;
}
