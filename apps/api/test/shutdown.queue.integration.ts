import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { expect,it } from "vitest";
import { MongoExecutionOutbox } from "@agentcontext/adapters-mongodb";
import { disposableQueue } from "../../../packages/adapters-sqs/test/local";
import { clock } from "../../../packages/adapters-mongodb/test/fixtures";
import { startFixture } from "./queue-execution-fixture";
import { publishOne,ServiceSettings } from "../src/queue-services";
it("drains an independent service during execution and preserves an unacknowledged checkpoint",async () => {
  const f = await startFixture(),local = await disposableQueue();
  try {
    const e = await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "shutdown" });
    await publishOne({ queue: local.queue,outbox: new MongoExecutionOutbox(f.runtime,clock),identity: "publisher",
      config: ServiceSettings.parse({}),event: () => {},random: () => 0 });
    const env = { ...process.env,MONGODB_DATABASE: f.database,MONGODB_ENVIRONMENT: "test",MONGODB_URI: f.config.uri,
      AWS_REGION: local.config.region,EXECUTION_QUEUE_URL: local.config.queueUrl,EXECUTION_DLQ_URL: local.config.dlqUrl,
      EXECUTION_LOCAL_ENDPOINT: local.config.localEndpoint,QUEUE_MAX_RECEIVES: "3",QUEUE_POLL_SECONDS: "1",
      QUEUE_VISIBILITY_SECONDS: "2",QUEUE_RENEW_MS: "500",WORKER_CONCURRENCY: "2",
      WORKER_COMPOSITION: fileURLToPath(new URL("./queue-drain-composition.ts",import.meta.url)) };
    const proc = fork(new URL("../src/queue-process.ts",import.meta.url),["worker"],{ execArgv: ["--import","tsx"],stdio: ["ignore","pipe","inherit","ipc"],env });
    const exit = once(proc,"exit");
    let output = "";
    proc.stdout!.on("data",chunk => { output += chunk.toString(); });
    try {
      const message = await Promise.race([once(proc,"message"),exit.then(() => { throw Error("Worker exited before checkpoint"); })]);
      expect(message[0]).toEqual({ point: "after-checkpoint" });
      proc.send("shutdown");
      expect((await exit)[0]).toBe(0);
      expect(output).toContain('"event":"draining"');
      expect(output).not.toContain('"event":"acknowledged"');
      expect(output).not.toContain("ReceiptHandle");
      const record = await f.db.collection("exec_records").findOne({ executionId: e.id });
      expect(record).toMatchObject({ lease: null,value: { status: "running" } });
      expect(await f.db.collection("exec_checkpoints").countDocuments({ executionId: e.id })).toBeGreaterThan(0);
      expect(await f.db.collection("fixture_model_entries").countDocuments({})).toBe(0);
      await expect.poll(async () => !!await local.queue.poll(),{ timeout: 6000 }).toBe(true);
    } finally { if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL"); await exit; }
  } finally { await local.close(); await f.close(); }
},30000);
