import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { secretAdministration,secretInspection,secretResolution,secretRetirement } from "@agentcontext/adapters-secrets-manager";
import { storageConformance } from "../../../packages/adapters-secrets-manager/test/conformance";
import { aws } from "./fixture";

it("passes the storage port contract over the pinned local AWS-compatible HTTP endpoint",async () => {
  if (process.env.AGENTCONTEXT_TEST_STACK !== "m611a") throw Error("Expected isolated Moto");
  const writer = secretAdministration(aws), reader = secretResolution(aws),inspector = secretInspection(aws),cleanup = secretRetirement(aws);
  try {
    const first = await storageConformance(randomUUID(),writer,reader,inspector);
    await cleanup.scheduleDeletion(first);
  } finally { writer.close(); reader.close(); inspector.close(); cleanup.close(); }
});
