import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { SqsExecutionQueue } from "@agentcontext/adapters-sqs";
import { expect,it } from "vitest";
import { MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { decision,pass,record,suspended,terminal } from "./suspension-fixture";

it("terminalizes denial on startup of the normal worker executable with an empty queue",async () => suspended(async s => {
  await decision(s,"denied");
  if (!(s.services.queue instanceof SqsExecutionQueue)) throw Error("Expected the disposable SQS adapter");
  const queue = s.services.queue.config;
  const env = { ...process.env,MONGODB_DATABASE: s.f.database,MONGODB_ENVIRONMENT: "test",MONGODB_URI: testSettings(s.f.database).uri,
    AWS_REGION: queue.region,EXECUTION_QUEUE_URL: queue.queueUrl,EXECUTION_DLQ_URL: queue.dlqUrl,EXECUTION_LOCAL_ENDPOINT: queue.localEndpoint,
    QUEUE_MAX_RECEIVES: "3",QUEUE_POLL_SECONDS: "1",QUEUE_VISIBILITY_SECONDS: "2",QUEUE_RENEW_MS: "500",SUSPENSION_INTERVAL_MS: "100",
    M65_FIXTURE_CONNECTOR: s.services.execution.jira!.connectorId,WORKER_COMPOSITION: fileURLToPath(new URL("./queue-jira-composition.ts",import.meta.url)) };
  const proc = fork(new URL("../src/queue-process.ts",import.meta.url),["worker"],{ env,execArgv: ["--import","tsx"],stdio: ["ignore","pipe","inherit","ipc"] });
  const exited = once(proc,"exit"),lines = createInterface({ input: proc.stdout! });
  const observed: string[] = [];
  const settled = new Promise<void>((resolve,reject) => lines.on("line",line => {
    const { event,classification } = JSON.parse(line);
    observed.push(event+(classification ? " "+classification : ""));
    if (event === "suspension_terminal") resolve();
    if (event === "suspension_failure" || event === "suspension_selection_failure") reject(Error(observed.join(", ")));
  }));
  const timeout = AbortSignal.timeout(45000);
  const deadline = once(timeout,"abort").then(() => { throw Error("Worker lifecycle deadline elapsed: "+observed.slice(-15).join(", ")); });
  try {
    await Promise.race([settled,deadline,exited.then(() => { throw Error("Worker closed before terminal settlement"); })]);
    proc.send("shutdown"); expect((await Promise.race([exited,deadline]))[0]).toBe(0);
    await terminal(s,"APPROVAL_DENIED");
    expect(await s.f.db.collection("fixture_model_entries").countDocuments({})).toBe(0);
    expect(await s.services.queue.poll()).toBeNull();
  } finally { lines.close(); if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL"); await exited; }
}),60000);

it.each(["before-suspension-select","after-suspension-claim","before-suspension-commit","after-suspension-commit"])(
  "recovers after terminating an independent process at %s",async cut => suspended(async s => {
    await decision(s,"denied");
    const start = s.services.execution.clock.now().getTime();
    async function child(time: number,point?: string) {
      const proc = fork(new URL("./suspension-child.ts",import.meta.url),[s.f.database,s.services.execution.jira!.connectorId,String(time),point ?? ""],
        { execArgv: ["--import","tsx"],stdio: ["ignore","ignore","inherit","ipc"] });
      const exit = once(proc,"exit");
      try {
        const [message] = await Promise.race([once(proc,"message"),exit.then(([code]) => { throw Error("Child exited before reporting: "+String(code)); })]);
        if (point) expect(message).toEqual({ point });
        else { expect((await exit)[0]).toBe(0); expect(message.events).toBeDefined(); }
        return message;
      } finally { if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL"); await exit; }
    }
    await child(start,cut);
    const before = (await record(s))!;
    expect(before.value.status).toBe(cut === "after-suspension-commit" ? "failed" : "waiting-human");
    if (cut === "after-suspension-claim" || cut === "before-suspension-commit") expect(before.recovery.dueMs).toBe(start+1000);
    await child(start+1000);
    await terminal(s,"APPROVAL_DENIED");
    expect(await s.f.db.collection("exec_outbox").countDocuments({ executionId: s.id })).toBe(1);
  }),180000);

it("recovers a majority committed terminal transition after actual acknowledgement loss",async () => suspended(async s => {
  const config = { ...testSettings(s.f.database),appName: "m65-suspension-commit",retries: 0 };
  const attempts: string[] = [];
  const writer = await MongoInfrastructure.open(config,e => { if (e.operation === "suspension-reconcile") attempts.push(e.result); });
  try {
    await decision(s,"denied");
    const events = await pass(s,{ runtime: writer,barrier: async point => {
      if (point === "before-suspension-commit") await s.f.db.admin().command({ configureFailPoint: "failCommand",mode: { times: 1 },data: {
        failCommands: ["commitTransaction"],appName: config.appName,writeConcernError: { code: 64,errmsg: "test acknowledgement" },
        errorLabels: ["UnknownTransactionCommitResult"] } });
    } });
    expect(events).toContain("unknown_outcome");
    expect(attempts).toEqual(["unknown_outcome"]);
    await writer.close();
    const reader = await MongoInfrastructure.open(testSettings(s.f.database));
    try { expect(await pass(s,{ runtime: reader })).toEqual([]); } finally { await reader.close(); }
    await terminal(s,"APPROVAL_DENIED");
  } finally { await s.f.db.admin().command({ configureFailPoint: "failCommand",mode: "off" }); await writer.close(); }
}),45000);
