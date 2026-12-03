import { ChangeMessageVisibilityCommand, DeleteMessageCommand, GetQueueAttributesCommand,
  ReceiveMessageCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { LogicalDeliveryIdDto, QueueNotificationDto } from "@agentcontext/contracts/execution";
import type { ExecutionNotificationQueue, NotificationDelivery } from "@agentcontext/ports/execution";
import { z } from "zod";

const seconds = z.number().int().min(0).max(43200);
const settings = z.object({
  region: z.string().regex(/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/u),
  queueUrl: z.string().url(), dlqUrl: z.string().url(), localEndpoint: z.string().url().optional(),
  waitSeconds: z.coerce.number().int().min(1).max(20).default(10),
  visibilitySeconds: z.coerce.number().int().min(2).max(43200).default(30),
  timeoutMs: z.coerce.number().int().min(100).max(60000).default(5000),
  maxReceives: z.coerce.number().int().min(2).max(1000).default(8)
}).strict();
export type QueueSettings = ReturnType<typeof queueSettings>;
export function queueSettings(raw: unknown) {
  const config = settings.parse(raw);
  const endpoint = config.localEndpoint && new URL(config.localEndpoint);
  if (endpoint && (endpoint.protocol !== "http:" || !["127.0.0.1","localhost","[::1]"].includes(endpoint.hostname) ||
      endpoint.username || endpoint.password || endpoint.pathname !== "/" || endpoint.search || endpoint.hash)) throw Error("Invalid local queue endpoint");
  const queues = [config.queueUrl,config.dlqUrl].map(value => new URL(value));
  for (const url of queues) {
    if (url.origin !== (endpoint ? endpoint.origin : "https://sqs."+config.region+".amazonaws.com") ||
        url.username || url.password || url.search || url.hash || !/^\/\d{12}\/[A-Za-z0-9_-]{1,80}$/u.test(url.pathname)) throw Error("Invalid Standard queue URL");
  }
  if (queues[0]!.pathname === queues[1]!.pathname || queues[0]!.pathname.split("/")[1] !== queues[1]!.pathname.split("/")[1]) throw Error("Invalid DLQ association");
  return Object.freeze(config);
}
export class QueueFailure extends Error {
  constructor(readonly kind: "configuration" | "unknown") { super(kind); }
}
async function bounded<T>(call: () => Promise<T>) {
  try { return await call(); }
  catch (error) {
    const name = error instanceof Error ? error.name : "";
    const definitive = ["AccessDenied","AccessDeniedException","InvalidAddress","QueueDoesNotExist","InvalidSecurity",
      "InvalidMessageContents","InvalidParameterValue","UnsupportedOperation","CredentialsProviderError"];
    throw new QueueFailure(definitive.includes(name) ? "configuration" : "unknown");
  }
}
export class SqsExecutionQueue implements ExecutionNotificationQueue {
  readonly config: QueueSettings;
  private readonly client: SQSClient;
  constructor(config: QueueSettings, client?: SQSClient) {
    config = queueSettings(config);
    this.config = config;
    this.client = client ?? new SQSClient({ region: config.region,maxAttempts: 1,useQueueUrlAsEndpoint: false,
      ...(config.localEndpoint ? { endpoint: config.localEndpoint,credentials: { accessKeyId: "local",secretAccessKey: "local" } } :
        { endpoint: "https://sqs."+config.region+".amazonaws.com" }) });
  }
  private call<T>(send: (options: { abortSignal: AbortSignal }) => Promise<T>, signal?: AbortSignal, extraMs = 0) {
    const timeout = AbortSignal.timeout(this.config.timeoutMs+extraMs);
    const abortSignal = signal ? AbortSignal.any([signal,timeout]) : timeout;
    return bounded(async () => {
      abortSignal.throwIfAborted();
      let stop!: () => void;
      const interrupted = new Promise<never>((_,reject) => { stop = () => reject(new QueueFailure("unknown")); });
      abortSignal.addEventListener("abort",stop,{ once: true });
      try { return await Promise.race([send({ abortSignal }),interrupted]); }
      finally { abortSignal.removeEventListener("abort",stop); }
    });
  }
  async publish(message: NotificationDelivery["message"], logicalId: string) {
    const body = QueueNotificationDto.parse({ ...message,schemaVersion: 1 });
    const value = LogicalDeliveryIdDto.parse(logicalId);
    const sent = await this.call(options => this.client.send(new SendMessageCommand({ QueueUrl: this.config.queueUrl,
      MessageBody: JSON.stringify(body),MessageAttributes: { logicalId: { DataType: "String",StringValue: value } } }),options));
    if (!sent.MessageId || sent.MessageId.length > 200) throw new QueueFailure("unknown");
    return sent.MessageId;
  }
  async poll(signal?: AbortSignal) {
    const { queueUrl: QueueUrl,waitSeconds,visibilitySeconds } = this.config;
    const response = await this.call(options => this.client.send(new ReceiveMessageCommand({ QueueUrl,WaitTimeSeconds: waitSeconds,
      VisibilityTimeout: visibilitySeconds,MaxNumberOfMessages: 1,MessageSystemAttributeNames: ["ApproximateReceiveCount"],MessageAttributeNames: ["All"]
    }),options),signal,waitSeconds*1000);
    const item = response.Messages?.[0];
    if (!item) return null;
    const receipt = item.ReceiptHandle;
    const attrs = item.MessageAttributes;
    const logicalId = LogicalDeliveryIdDto.safeParse(attrs?.logicalId?.StringValue);
    const attempt = Number(item.Attributes?.ApproximateReceiveCount);
    if (!receipt || !item.Body || Buffer.byteLength(item.Body) > 2048 || !logicalId.success || attrs?.logicalId?.DataType !== "String" ||
        Object.keys(attrs).length !== 1 || !Number.isSafeInteger(attempt) || attempt < 1) return "invalid" as const;
    let raw: unknown;
    try { raw = JSON.parse(item.Body); } catch { return "invalid" as const; }
    const decoded = QueueNotificationDto.safeParse(raw);
    if (!decoded.success) return "invalid" as const;
    const { executionId,simulationGeneration } = decoded.data;
    return Object.freeze({ message: Object.freeze({ executionId,simulationGeneration }),logicalId: logicalId.data,attempt,
      acknowledge: async () => { await this.call(options => this.client.send(new DeleteMessageCommand({ QueueUrl,ReceiptHandle: receipt }),options)); },
      visibility: async (delay: number) => {
        const VisibilityTimeout = seconds.parse(delay);
        await this.call(options => this.client.send(new ChangeMessageVisibilityCommand({ QueueUrl,ReceiptHandle: receipt,VisibilityTimeout }),options));
      }
    });
  }
  async health() {
    const config = this.config;
    const source = await this.call(options => this.client.send(new GetQueueAttributesCommand({ QueueUrl: config.queueUrl,
      AttributeNames: ["QueueArn","RedrivePolicy","FifoQueue","ApproximateNumberOfMessages","ApproximateNumberOfMessagesNotVisible"] }),options));
    const dlq = await this.call(options => this.client.send(new GetQueueAttributesCommand({ QueueUrl: config.dlqUrl,
      AttributeNames: ["QueueArn","FifoQueue","ApproximateNumberOfMessages"] }),options));
    let policy: unknown;
    try { policy = JSON.parse(source.Attributes?.RedrivePolicy ?? "null"); } catch { throw new QueueFailure("configuration"); }
    const parsed = z.object({ deadLetterTargetArn: z.string().min(1),maxReceiveCount: z.coerce.number().int() }).safeParse(policy);
    if (!parsed.success || parsed.data.maxReceiveCount !== config.maxReceives || parsed.data.deadLetterTargetArn !== dlq.Attributes?.QueueArn ||
        source.Attributes?.FifoQueue === "true" || dlq.Attributes?.FifoQueue === "true") throw new QueueFailure("configuration");
    const count = z.string().regex(/^\d+$/u).transform(Number).pipe(z.number().int().nonnegative().safe());
    const counts = z.object({ available: count,inFlight: count,deadLettered: count }).safeParse({
      available: source.Attributes?.ApproximateNumberOfMessages,inFlight: source.Attributes?.ApproximateNumberOfMessagesNotVisible,
      deadLettered: dlq.Attributes?.ApproximateNumberOfMessages
    });
    if (!source.Attributes?.QueueArn || !counts.success) throw new QueueFailure("unknown");
    return counts.data;
  }
  close() { this.client.destroy(); }
}
