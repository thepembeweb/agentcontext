import type { MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { createDemoRuntime } from "@agentcontext/demo-runtime";
import { composeExecution as localModel } from "./queue-model";

// Explicit disposable installation for the independent worker executable.
export async function composeExecution(runtime: MongoInfrastructure) {
  const deps = localModel(runtime),connectorId = process.env.M65_FIXTURE_CONNECTOR;
  if (!connectorId) throw Error("Missing controlled connector");
  const hasher = { hash: async (s: string) => s,verify: async (s: string,h: string) => s === h };
  const demo = await createDemoRuntime({ clock: deps.clock,hasher,executionScheduler: { schedule: () => () => {} },
    executionHandler: { async execute() { throw Error("Lifecycle inspection entered the demo graph"); } },tokens: { ...hasher,issue: async () => { throw Error("Unused fixture token"); } } });
  await demo.load("jira-follow-up");
  await demo.state.stopWorker();
  const provider = demo.state.jira;
  if (!provider) throw Error("Missing controlled Jira provider");
  return { ...deps,jira: { connectorId,projectKey: "CHECKOUT",provider,gateway: demo.state.toolGateway } };
}
