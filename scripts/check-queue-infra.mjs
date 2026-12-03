import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const template = JSON.parse(await readFile(new URL("../infra/queue/standard-queues.json",import.meta.url),"utf8"));
const local = await readFile(new URL("../infra/queue/elasticmq.conf",import.meta.url),"utf8");
const { ExecutionQueue,ExecutionDLQ,TransportSecurity,PublisherPolicy,WorkerPolicy,OperatorPolicy } = template.Resources;
const source = ExecutionQueue.Properties, dead = ExecutionDLQ.Properties;
const arn = name => ({ "Fn::GetAtt": [name,"Arn"] });
assert.equal(ExecutionQueue.Type,"AWS::SQS::Queue");
assert.equal(ExecutionDLQ.Type,"AWS::SQS::Queue");
for (const queue of [source,dead]) {
  assert.equal(queue.SqsManagedSseEnabled,true);
  assert.ok(!queue.FifoQueue);
}
assert.ok(dead.MessageRetentionPeriod > source.MessageRetentionPeriod);
assert.deepEqual(source.RedrivePolicy.deadLetterTargetArn,arn("ExecutionDLQ"));
assert.equal(dead.RedriveAllowPolicy.redrivePermission,"byQueue");
assert.ok(local.includes("maxReceiveCount = "+source.RedrivePolicy.maxReceiveCount));
assert.deepEqual(TransportSecurity.Properties.PolicyDocument.Statement[0].Condition,{ Bool: { "aws:SecureTransport":"false" } });
for (const [policy,queue,operations] of [
  [PublisherPolicy,"ExecutionQueue",["SendMessage"]],
  [WorkerPolicy,"ExecutionQueue",["ReceiveMessage","DeleteMessage","ChangeMessageVisibility"]],
  [OperatorPolicy,"ExecutionDLQ",["ReceiveMessage","ChangeMessageVisibility","DeleteMessage"]]
]) {
  assert.deepEqual(policy.Properties.PolicyDocument.Statement,[
    { Effect: "Allow",Action: ["sqs:GetQueueAttributes"],Resource: [arn("ExecutionQueue"),arn("ExecutionDLQ")] },
    { Effect: "Allow",Action: operations.map(a => "sqs:"+a),Resource: arn(queue) }
  ]);
}
console.log("Verified Standard queue, retention, scoped redrive, encryption, TLS and identity policies.");
