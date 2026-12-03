import { once } from "node:events";
import type { MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { composeExecution as localExecution } from "./queue-model";

export function composeExecution(runtime: MongoInfrastructure) {
  let first = true;
  return localExecution(runtime,0,async point => {
    if (!first || point !== "after-checkpoint") return;
    first = false;
    const resume = once(process,"message");
    process.send?.({ point });
    await resume;
  });
}
