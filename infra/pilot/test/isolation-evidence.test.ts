import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { proposalIdentity } from "../src/approval";
import { parsePilotConfig, roles, type PilotRole } from "../src/config";
import { collectPilotEvidence } from "../src/isolation-evidence";

const config = parsePilotConfig(JSON.parse(readFileSync(new URL("../review.json", import.meta.url), "utf8")));
const sha = "a".repeat(40);
const date = "2026-12-11T00:00:00Z";
const template = { Metadata: { PilotProposal: proposalIdentity(config, sha) } };

test("COV-R20 evidence collection fails closed before enumerating the wrong account or deployment", () => {
  const calls: string[] = [];
  assert.throws(() => collectPilotEvidence(config, sha, date, (service, command) => {
    calls.push(service + ":" + command);
    return "000000000000";
  }), /AWS account differs/u);
  assert.deepEqual(calls, ["sts:get-caller-identity"]);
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
  assert.equal(report.sections["runningTaskIds/api"]?.status, "observed");
  assert.ok(commands.some(command => command === "secretsmanager:list-secret-version-ids"));
  assert.ok(commands.every(command => !/(get-secret-value|exec|create-|delete-|update-)/u.test(command)));
});

function fixture() {
  const target = structuredClone(config);
  const stackName = template.Metadata.PilotProposal.stackName;
  const services = roles.map(role => {
    target.workloads[role].desired = 1;
    const name = stackName + "-" + role;
    const definition = `arn:aws:ecs:${target.region}:${target.account}:task-definition/${name}:2`;
    return { name, arn: `arn:aws:ecs:${target.region}:${target.account}:service/${stackName}/${name}`,
      definition, status: "ACTIVE", desired: 1, running: 1, pending: 0, exec: false,
      deployments: [{ status: "PRIMARY", definition, desired: 1, running: 1, pending: 0, rollout: "COMPLETED", failed: 0 }] };
  });
  const tasks = services.map(({ name, definition }, index) => ({
    arn: "task-" + index, group: "service:" + name, definition, platform: "1.4.0",
    status: "RUNNING", health: "HEALTHY", exec: false,
    containers: [{ name: String(roles[index]!), digest: target.workloads[roles[index]!].image.split("@")[1]!,
      health: "HEALTHY", status: "RUNNING" }]
  }));
  const taskIds = tasks.map(task => [task.arn]);
  function collect() {
    return collectPilotEvidence(target, sha, date, (service, command, ...args) => {
      if (service === "sts") return target.account;
      if (command === "get-template") return { Metadata: { PilotProposal: proposalIdentity(target, sha) } };
      if (command === "describe-clusters") return [{ status: "ACTIVE" }];
      if (command === "describe-services") return services;
      if (command === "list-tasks") {
        assert.ok(args.includes("--service-name"));
        const index = roles.findIndex(role => args[args.indexOf("--service-name") + 1] === stackName + "-" + role);
        assert.notEqual(index, -1);
        return taskIds[index];
      }
      if (command === "describe-tasks") return tasks.filter(task => args.includes(task.arn));
      return null;
    });
  }
  return { target, services, tasks, taskIds, collect };
}

test("COV-R01 and COV-R19 observe all stable workloads and leave provenance unavailable", () => {
  const report = fixture().collect();
  assert.equal(report.runningTaskCoverage, "observed");
  for (const role of roles) {
    assert.equal(report.workloads[role].status, "observed");
    assert.equal(report.workloads[role].healthyRunning, 1);
    assert.equal(report.imageDigests[role]?.status, "matches");
  }
  assert.equal(report.manual.imageProvenanceAndScan, "unavailable");
});

const coverageCases: [string, PilotRole, "unavailable" | "mismatch", (input: ReturnType<typeof fixture>, index: number) => void][] = [
  ["COV-R02 API shortfall", "api", "unavailable", ({ services }, i) => { services[i]!.running = 0; }],
  ["COV-R03 Publisher shortfall", "publisher", "unavailable", ({ services }, i) => { services[i]!.running = 0; }],
  ["COV-R04 Execution shortfall", "execution", "unavailable", ({ services }, i) => { services[i]!.running = 0; }],
  ["COV-R05 Credential shortfall", "credential", "unavailable", ({ services }, i) => { services[i]!.running = 0; }],
  ["COV-R06 desired count differs", "api", "unavailable", ({ services }, i) => { services[i]!.desired = 2; }],
  ["COV-R07 pending tasks", "api", "unavailable", ({ services }, i) => { services[i]!.pending = 1; }],
  ["COV-R08 unhealthy task", "api", "unavailable", ({ tasks }, i) => { tasks[i]!.health = "UNHEALTHY"; }],
  ["COV-R09 non-running task", "api", "unavailable", ({ tasks }, i) => { tasks[i]!.status = "PENDING"; }],
  ["COV-R10 stale task", "api", "mismatch", ({ tasks }, i) => { tasks[i]!.definition = tasks[i]!.definition.replace(/:2$/u, ":1"); }],
  ["COV-R11 in-progress rollout", "api", "unavailable", ({ services }, i) => { services[i]!.deployments[0]!.rollout = "IN_PROGRESS"; }],
  ["COV-R12 failed rollout", "api", "unavailable", ({ services }, i) => { services[i]!.deployments[0]!.rollout = "FAILED"; }],
  ["COV-R13 task ECS Exec", "api", "mismatch", ({ tasks }, i) => { tasks[i]!.exec = true; }],
  ["COV-R14 digest mismatch", "api", "mismatch", ({ tasks }, i) => { tasks[i]!.containers[0]!.digest = "sha256:" + "9".repeat(64); }],
  ["COV-R15 missing container", "api", "unavailable", ({ tasks }, i) => { tasks[i]!.containers = []; }],
  ["COV-R16 missing service", "api", "unavailable", ({ services }, i) => { services.splice(i, 1); }],
  ["COV-R17 missing task", "api", "unavailable", ({ tasks }, i) => { tasks.splice(i, 1); }],
  ["COV-R18 zero desired", "api", "unavailable", ({ target, services, taskIds }, i) => {
    target.workloads.api.desired = 0;
    Object.assign(services[i]!, { desired: 0, running: 0 });
    Object.assign(services[i]!.deployments[0]!, { desired: 0, running: 0 });
    taskIds[i] = [];
  }],
  ["missing rollout state", "api", "unavailable", ({ services }, i) => { services[i]!.deployments[0]!.rollout = ""; }],
  ["unhealthy container", "api", "unavailable", ({ tasks }, i) => { tasks[i]!.containers[0]!.health = "UNKNOWN"; }],
  ["unexpected sidecar", "api", "mismatch", ({ tasks }, i) => {
    const containers = tasks[i]!.containers;
    containers.push({ ...containers[0]!, name: "sidecar" });
  }],
  ["duplicate task observation", "api", "unavailable", ({ tasks }, i) => { tasks.push(tasks[i]!); }],
  ["wrong service task group", "api", "mismatch", ({ tasks }, i) => { tasks[i]!.group = tasks[1]!.group; }],
  ["old Fargate platform", "api", "unavailable", ({ tasks }, i) => { tasks[i]!.platform = "1.3.0"; }],
  ["service ECS Exec", "api", "mismatch", ({ services }, i) => { services[i]!.exec = true; }],
  ["extra deployment", "api", "unavailable", ({ services }, i) => {
    const deployments = services[i]!.deployments;
    deployments.push({ ...deployments[0]!, status: "ACTIVE" });
  }],
  ["failed task count", "api", "unavailable", ({ services }, i) => { services[i]!.deployments[0]!.failed = 1; }],
  ["missing image digest", "api", "unavailable", ({ tasks }, i) => { tasks[i]!.containers[0]!.digest = ""; }]
];
for (const [name, role, status, change] of coverageCases) {
  test(name, () => {
    const input = fixture();
    change(input, roles.indexOf(role));
    const report = input.collect();
    assert.equal(report.workloads[role].status, status);
    assert.ok(report.workloads[role].reasons.length);
    assert.equal(report.runningTaskCoverage, status);
  });
}

test("counts every listed replica and rejects a mixture of approved and different image digests", () => {
  const input = fixture();
  input.target.workloads.api.desired = 2;
  const service = input.services[0]!;
  Object.assign(service, { desired: 2, running: 2 });
  Object.assign(service.deployments[0]!, { desired: 2, running: 2 });
  const replica = structuredClone(input.tasks[0]!);
  replica.arn = "task-api-second";
  input.tasks.push(replica);
  assert.equal(input.collect().runningTaskCoverage, "unavailable");
  input.taskIds[0]!.push(replica.arn);
  const report = input.collect();
  assert.equal(report.workloads.api.healthyRunning, 2);
  assert.equal(report.runningTaskCoverage, "observed");
  replica.containers[0]!.digest = "sha256:" + "9".repeat(64);
  const mixed = input.collect();
  assert.equal(mixed.imageDigests.api?.status, "mismatch");
  assert.equal(mixed.runningTaskCoverage, "mismatch");
});
