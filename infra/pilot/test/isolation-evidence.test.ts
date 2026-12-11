import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { proposalIdentity } from "../src/approval";
import { parsePilotConfig } from "../src/config";
import { collectPilotEvidence } from "../src/isolation-evidence";

const config = parsePilotConfig(JSON.parse(readFileSync(new URL("../review.json", import.meta.url), "utf8")));
const sha = "a".repeat(40);
const date = "2026-12-11T00:00:00Z";
const template = { Metadata: { PilotProposal: proposalIdentity(config, sha) } };

test("evidence collection fails closed before enumerating the wrong account or deployment", () => {
  assert.throws(() => collectPilotEvidence(config, sha, date, () => "000000000000"), /AWS account differs/u);
  assert.throws(() => collectPilotEvidence(config, sha, date, service =>
    service === "sts" ? config.account : {}), /Deployed proposal differs/u);
});

test("records observed metadata and missing runtime evidence separately", () => {
  const commands: string[] = [];
  const report = collectPilotEvidence(config, sha, date, (service, command, ...args) => {
    commands.push(service + ":" + command);
    if (service === "sts") return config.account;
    if (service === "cloudformation") return JSON.stringify(template);
    if (command === "list-tasks") return [];
    if (command === "describe-secret") return { arn: args[1], tags: [] };
    throw new Error("unavailable");
  });
  assert.equal(report.identity.candidate, sha);
  assert.equal(report.runningTaskCoverage, "unavailable");
  assert.equal(report.manual.mongoPrivileges, "unavailable");
  assert.equal(report.sections.services?.status, "unavailable");
  assert.equal(report.sections["runningTaskIds"]?.status, "observed");
  assert.ok(commands.some(command => command === "secretsmanager:list-secret-version-ids"));
  assert.ok(commands.every(command => !/(get-secret-value|exec|create-|delete-|update-)/u.test(command)));
});
