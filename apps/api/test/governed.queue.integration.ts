import { it } from "vitest";
import { disposableQueue } from "../../../packages/adapters-sqs/test/local";
import { governedJourney } from "./governed-journey";
it.each(["approved","denied","registration-rollback","revoke-and-restore","waiting-tool","unknown-tool","cancel-suspended","cancel-after-issue"])("delivers the governed Jira graph through SQS after %s",async scenario => {
  const local = await disposableQueue();
  try { await governedJourney(scenario,local.queue); } finally { await local.close(); }
},30000);
