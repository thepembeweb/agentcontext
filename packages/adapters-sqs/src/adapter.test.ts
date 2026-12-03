import { expect,it,vi } from "vitest";
import { SQSClient } from "@aws-sdk/client-sqs";
import { SqsExecutionQueue,queueSettings } from "./index";

const base = "http://127.0.0.1:9325";
const raw = { queueUrl: base+"/000000000000/source",dlqUrl: base+"/000000000000/dead",localEndpoint: base,region: "us-east-1" };
const logicalId = "a".repeat(64);
const message = { executionId: "execution",simulationGeneration: 1 };
const received = () => ({ Body: JSON.stringify({ ...message,schemaVersion: 1 }),ReceiptHandle: "private-receipt",
  Attributes: { ApproximateReceiveCount: "2" },MessageAttributes: { logicalId: { StringValue: logicalId,DataType: "String" } } });
function fixture() {
  const config = queueSettings(raw);
  const client = new SQSClient({ region: config.region });
  const send = vi.fn<(command: { input: unknown },options?: unknown) => Promise<unknown>>();
  Object.assign(client,{ send });
  return { queue: new SqsExecutionQueue(config,client),send };
}
it("publishes a detached minimal body and stable attribute through the pinned SDK",async () => {
  const { queue,send } = fixture();
  send.mockResolvedValue({ MessageId: "sqs-id" });
  const input = { ...message };
  const sent = queue.publish(input,logicalId);
  input.executionId = "mutated";
  expect(await sent).toBe("sqs-id");
  expect(send.mock.calls[0]?.[0].input).toMatchObject({ QueueUrl: raw.queueUrl,
    MessageBody: JSON.stringify({ ...message,schemaVersion: 1 }),MessageAttributes: { logicalId: { DataType: "String",StringValue: logicalId } } });
  queue.close();
});
it("binds every change and delete to the captured receipt, keeping it out of diagnostics",async () => {
  const { queue,send } = fixture();
  const item = received();
  send.mockResolvedValueOnce({ Messages: [item] }).mockResolvedValue({});
  const receipt = await queue.poll();
  if (!receipt || receipt === "invalid") throw Error("Missing receipt");
  item.ReceiptHandle = "other";
  expect(JSON.stringify(receipt)).not.toContain("private-receipt");
  expect(Object.isFrozen(receipt.message)).toBe(true);
  await receipt.visibility(9);
  await receipt.acknowledge();
  expect(send.mock.calls.map(c => c[0].input)).toMatchObject([{ MaxNumberOfMessages: 1,WaitTimeSeconds: 10 },
    { ReceiptHandle: "private-receipt",VisibilityTimeout: 9 },{ ReceiptHandle: "private-receipt" }]);
  await expect(receipt.visibility(43201)).rejects.toThrow();
  queue.close();
});
it.each(["{",JSON.stringify({ ...message,schemaVersion: 2 }),JSON.stringify({ ...message,schemaVersion: 1,prompt: "private" }),"x".repeat(2049)])(
  "quarantines invalid body %#",async Body => {
    const { queue,send } = fixture();
    send.mockResolvedValue({ Messages: [{ ...received(),Body }] });
    expect(await queue.poll()).toBe("invalid");
    expect(send).toHaveBeenCalledTimes(1);
    queue.close();
  });
it("uses the latest receipt after the service rejects an older handle",async () => {
  const { queue,send } = fixture();
  send.mockResolvedValueOnce({ Messages: [received()] })
    .mockResolvedValueOnce({ Messages: [{ ...received(),ReceiptHandle: "new-receipt" }] });
  const previous = await queue.poll(),current = await queue.poll();
  if (!previous || previous === "invalid" || !current || current === "invalid") throw Error("Expected two receipts");
  send.mockRejectedValueOnce(Object.assign(Error("stale receipt"),{ name: "ReceiptHandleIsInvalid" })).mockResolvedValue({});
  await expect(previous.visibility(1)).rejects.toMatchObject({ kind: "unknown" });
  await current.acknowledge();
  expect(send.mock.calls[3]?.[0].input).toEqual({ QueueUrl: raw.queueUrl,ReceiptHandle: "new-receipt" });
  queue.close();
});
it("keeps an unavailable queue count distinct from an empty queue",async () => {
  const { queue,send } = fixture();
  send.mockResolvedValueOnce({ Attributes: { QueueArn: "source",RedrivePolicy: JSON.stringify({ deadLetterTargetArn: "dead",maxReceiveCount: 8 }),
    ApproximateNumberOfMessages: "0",ApproximateNumberOfMessagesNotVisible: "0" } }).mockResolvedValueOnce({ Attributes: { QueueArn: "dead" } });
  await expect(queue.health()).rejects.toMatchObject({ kind: "unknown" });
  queue.close();
});
it("rejects incompatible endpoints, versions, unbounded polls and unsafe visibility",() => {
  for (const override of [{ localEndpoint: undefined },{ localEndpoint: "http://example.test" },{ queueUrl: raw.dlqUrl },
    { queueUrl: raw.queueUrl+".fifo" },{ waitSeconds: 21 },{ visibilitySeconds: 43201 }]) expect(() => queueSettings({ ...raw,...override })).toThrow();
});
it("cancels a pending long poll even while the SDK is waiting for credentials",async () => {
  const { queue,send } = fixture();
  send.mockImplementation(() => new Promise<never>(() => {}));
  const stop = new AbortController();
  const received = queue.poll(stop.signal);
  stop.abort();
  await expect(received).rejects.toMatchObject({ kind: "unknown" });
  queue.close();
});
it("classifies uncertain sends without exposing provider error content",async () => {
  const { queue,send } = fixture();
  send.mockRejectedValue(Error("sensitive provider details"));
  await expect(queue.publish(message,logicalId)).rejects.toMatchObject({ message: "unknown" });
  queue.close();
});
