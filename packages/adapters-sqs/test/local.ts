import { randomUUID } from "node:crypto";
import { CreateQueueCommand,DeleteQueueCommand,GetQueueAttributesCommand,ReceiveMessageCommand,SendMessageCommand,ChangeMessageVisibilityCommand,SQSClient } from "@aws-sdk/client-sqs";
import { SqsExecutionQueue,queueSettings } from "../src";

const endpoint = (process.env.AGENTCONTEXT_TEST_STACK === "m611a" ? "http://127.0.0.1:9331" : "http://127.0.0.1:9325");
const region = "us-east-1";
export async function disposableQueue() {
  const prefix = "m65-"+randomUUID();
  const client = new SQSClient({ endpoint,region,maxAttempts: 1,credentials: { accessKeyId: "local",secretAccessKey: "local" } });
  const dlqUrl = endpoint+"/000000000000/"+prefix+"-dead",queueUrl = endpoint+"/000000000000/"+prefix;
  const config = queueSettings({ localEndpoint: endpoint,region,queueUrl,dlqUrl,waitSeconds: 1,visibilitySeconds: 2,maxReceives: 3 });
  const queue = new SqsExecutionQueue(config);
  async function close() {
    try {
      await client.send(new DeleteQueueCommand({ QueueUrl: queueUrl }));
      await client.send(new DeleteQueueCommand({ QueueUrl: dlqUrl }));
    } finally { client.destroy(); queue.close(); }
  }
  await client.send(new CreateQueueCommand({ QueueName: prefix+"-dead" }));
  const arn = (await client.send(new GetQueueAttributesCommand({ QueueUrl: dlqUrl,AttributeNames: ["QueueArn"] }))).Attributes?.QueueArn;
  await client.send(new CreateQueueCommand({ QueueName: prefix,Attributes: {
    RedrivePolicy: JSON.stringify({ deadLetterTargetArn: arn,maxReceiveCount: "3" }) } }));
  await queue.health();
  return { config,queue,close,poison: () => client.send(new SendMessageCommand({ QueueUrl: queueUrl,MessageBody: "invalid" })),
    async unhidePoison() {
      const received = await client.send(new ReceiveMessageCommand({ QueueUrl: queueUrl,VisibilityTimeout: 0,WaitTimeSeconds: 1 }));
      return received.Messages?.length ?? 0;
    },
    async deadLetter() {
      return (await client.send(new ReceiveMessageCommand({ QueueUrl: dlqUrl,WaitTimeSeconds: 1 }))).Messages?.[0];
    },
    async release(ReceiptHandle: string) { await client.send(new ChangeMessageVisibilityCommand({ QueueUrl: queueUrl,ReceiptHandle,VisibilityTimeout: 0 })); }
  };
}
