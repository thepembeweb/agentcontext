import { readFileSync } from "node:fs";
import { App } from "aws-cdk-lib";
import { parsePilotConfig, pilotName } from "./config";
import { currentCandidate, proposalIdentity } from "./approval";
import { PilotStack } from "./stack";

const app = new App({ analyticsReporting: false });
const path: unknown = app.node.tryGetContext("config");
if (typeof path !== "string" || !path.endsWith(".json")) throw new Error("Specify a pilot JSON config with -c config=<file>");
let raw: unknown;
try { raw = JSON.parse(readFileSync(path, "utf8")); } catch { throw new Error("Could not read the pilot JSON configuration"); }
const config = parsePilotConfig(raw);
const stack = new PilotStack(app, "Pilot", {
  stackName: pilotName(config),
  env: { account: config.account, region: config.region },
  terminationProtection: true,
  config
});
if (config.approval.mode === "approved") {
  stack.templateOptions.metadata = { ...stack.templateOptions.metadata, PilotProposal: proposalIdentity(config, currentCandidate()) };
}
