import { it } from "vitest";
import { governedJourney } from "./governed-journey";

it.each(["approved","revoke-and-restore","logout-after-issue"])("recovers the governed OpenAI Jira graph after %s",async scenario => {
  await governedJourney(scenario);
},30000);
