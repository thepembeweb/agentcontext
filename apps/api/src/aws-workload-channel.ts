import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, request as send, type IncomingMessage, type ServerResponse } from "node:http";
import { attributionSchema, awsProjectionSeal, PersistenceError, type Attribution } from "@agentcontext/adapters-mongodb";
import { CheckpointJsonDto, ToolAttemptReceiptDto, ToolInvocationInputDto } from "@agentcontext/contracts/execution";
import { lambdaToolContracts, lambdaToolOperation } from "@agentcontext/contracts/lambda-tools";
import { guardrailLimits, lambdaSdkDataset } from "@agentcontext/domain";
import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";
import type { Clock } from "@agentcontext/ports";
import type { ProtectedReadRequest } from "@agentcontext/ports/execution";
import { z } from "zod";

const path = "/internal/aws/read";
export const awsHealthPath = "/internal/aws/health";
const maxReadBytes = 32_768;
const maxReplyBytes = guardrailLimits.providerBytes + 1_024;
const maxTimeMs = 30_000;
const hex = z.string().regex(/^[a-f0-9]{64}$/u);
const envelope = z.object({
  scopeDigest: hex,
  actor: attributionSchema,
  deadline: z.number().positive().int().safe(),
  request: z.object({
    tool: ToolInvocationInputDto.shape.tool,
    receipt: ToolAttemptReceiptDto,
    args: ToolInvocationInputDto.shape.arguments,
    connectorId: z.string().min(1).max(128),
    resource: ToolInvocationInputDto.shape.resource.unwrap(),
    observedAt: z.string().datetime(),
    timeoutMs: z.number().int().min(1).max(maxTimeMs)
  }).strict()
}).strict();
const failure = z.enum(["TOOL_PERMISSION","TOOL_TIMEOUT","TOOL_CANCELLED","INVALID_ARGUMENTS","INVALID_OUTPUT","UNKNOWN_OUTCOME"]);
const rejected = z.object({ failure }).strict();
const projected = z.object({ issueProof: hex,value: z.unknown(),seal: awsProjectionSeal }).strict();
const invalid = () => new ToolGatewayError("INVALID_OUTPUT");
type Envelope = z.output<typeof envelope>;

export interface AwsChannelSettings {
  socketPath: string;
  scopeDigest: string;
  token: string;
}

function channel(settings: AwsChannelSettings) {
  const { socketPath,scopeDigest,token } = settings;
  if (!socketPath.startsWith("/") && !socketPath.startsWith("\\\\.\\pipe\\") ||
      !hex.safeParse(scopeDigest).success || !hex.safeParse(token).success) throw new Error("Invalid AWS workload channel");
  return { socketPath,scopeDigest,token };
}

function authorised(header: string | undefined, token: string) {
  if (header?.length !== 71 || !header.startsWith("Bearer ")) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(header.slice(7)),digest(token));
}

async function boundedBody(message: IncomingMessage, limit: number) {
  let total = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of message) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += value.length;
    if (total > limit) throw new Error("Body exceeds channel limit");
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks,total).toString("utf8")) as unknown;
}

function parseProjection(request: ProtectedReadRequest, input: unknown) {
  const op = lambdaToolOperation(request.tool), wrapper = projected.safeParse(input);
  if (!op || !wrapper.success) throw invalid();
  const value = lambdaToolContracts[op].output.safeParse(wrapper.data.value);
  if (!value.success || value.data.synthetic || value.data.dataset !== lambdaSdkDataset ||
      value.data.tool.id !== request.tool.id || value.data.tool.version !== request.tool.version ||
      value.data.observedAt !== request.observedAt) throw invalid();
  return { issueProof: wrapper.data.issueProof,value: CheckpointJsonDto.parse(value.data),seal: wrapper.data.seal };
}

function response(reply: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  if (Buffer.byteLength(text) > maxReplyBytes) throw invalid();
  reply.writeHead(status,{ "content-type": "application/json","cache-control": "no-store","connection": "close" });
  reply.end(text);
}

function rejection(error: unknown) {
  if (error instanceof ToolGatewayError && failure.safeParse(error.reason).success) return error.reason;
  if (error instanceof PersistenceError && ["conflict","not_found"].includes(error.code)) return "TOOL_PERMISSION";
  if (error instanceof PersistenceError && error.code === "timeout") return "TOOL_TIMEOUT";
  return "UNKNOWN_OUTCOME";
}

export function protectedAwsServer(settings: AwsChannelSettings,clock: Clock,
  dispatch: (actor: Attribution, request: ProtectedReadRequest,deadline: number,signal: AbortSignal) => Promise<unknown>,
  deployment?: {
    health: () => { deploymentDigest: string; bootNonce: string; stage: "bootstrap" | "enabled" | "withdrawn" };
    inScope: (actor: Attribution,request: ProtectedReadRequest) => boolean;
  }) {
  const config = channel(settings);
  const server = createServer({ requestTimeout: maxTimeMs,headersTimeout: 5_000,keepAliveTimeout: 1_000,maxHeaderSize: 4096 },
    async (incoming,reply) => {
      const browser = incoming.headers.origin !== undefined || incoming.headers["sec-fetch-site"] !== undefined ||
        incoming.headers.cookie !== undefined;
      const authorized = !browser && authorised(incoming.headers.authorization,config.token);
      if (deployment && authorized && incoming.method === "GET" && incoming.url === awsHealthPath &&
          incoming.headers["x-acceptance-scope"] === config.scopeDigest) {
        response(reply,200,{ scopeDigest: config.scopeDigest,...deployment.health() });
        return;
      }
      if (incoming.method !== "POST" || incoming.url !== path || !authorized) {
        response(reply,404,{ failure: "TOOL_PERMISSION" });
        return;
      }
      const stat = Number(incoming.headers["content-length"]);
      if (incoming.headers["content-type"] !== "application/json" || incoming.headers["transfer-encoding"] !== undefined ||
          !Number.isInteger(stat) || stat < 1 || stat > maxReadBytes) {
        response(reply,400,{ failure: "INVALID_ARGUMENTS" });
        return;
      }
      const cancellation = new AbortController();
      reply.once("close",() => cancellation.abort());
      try {
        const body = envelope.safeParse(await boundedBody(incoming,maxReadBytes));
        if (!body.success || body.data.scopeDigest !== config.scopeDigest || !lambdaToolOperation(body.data.request.tool)) {
          response(reply,400,{ failure: "INVALID_ARGUMENTS" });
          return;
        }
        const { actor,request,deadline } = body.data;
        if (deployment && (!deployment.inScope(actor,request) || deployment.health().stage !== "enabled")) {
          response(reply,403,{ failure: "TOOL_PERMISSION" });
          return;
        }
        const duration = deadline - clock.now().getTime();
        if (duration < 1 || duration > request.timeoutMs) throw new ToolGatewayError("TOOL_TIMEOUT");
        const signal = AbortSignal.any([cancellation.signal,AbortSignal.timeout(duration)]);
        signal.throwIfAborted();
        const result = await dispatch(actor,{ ...request,timeoutMs: duration },deadline,signal);
        if (signal.aborted) throw new ToolGatewayError("TOOL_TIMEOUT");
        response(reply,200,parseProjection(request,result));
      } catch (error) {
        if (!reply.destroyed) response(reply,409,{ failure: rejection(error) });
      }
    });
  server.maxConnections = 32;
  server.setTimeout(maxTimeMs,socket => socket.destroy());
  return server;
}

export function protectedAwsClient(settings: AwsChannelSettings,clock: Clock,actor: Attribution) {
  const config = channel(settings), principal = attributionSchema.parse(actor);
  return async (request: ProtectedReadRequest, signal: AbortSignal) => {
    const timeoutMs = Math.min(request.timeoutMs,maxTimeMs);
    const body: Envelope = envelope.parse({ scopeDigest: config.scopeDigest,actor: principal,
      deadline: clock.now().getTime() + timeoutMs,request: { ...request,timeoutMs } });
    const payload = JSON.stringify(body), size = Buffer.byteLength(payload);
    if (size > maxReadBytes) throw new ToolGatewayError("INVALID_ARGUMENTS");
    signal.throwIfAborted();
    const deadline = AbortSignal.timeout(timeoutMs);
    const result = await new Promise<unknown>((resolve,reject) => {
      const call = send({ socketPath: config.socketPath,path,method: "POST",agent: false,signal: AbortSignal.any([signal,deadline]),
        headers: { authorization: "Bearer " + config.token,"content-type": "application/json","content-length": size } },
      incoming => {
        void (async () => {
          if (incoming.headers["content-type"] !== "application/json") throw invalid();
          const data = await boundedBody(incoming,maxReplyBytes);
          if (incoming.statusCode === 200) return data;
          const error = rejected.safeParse(data);
          throw new ToolGatewayError(error.success ? error.data.failure : "UNKNOWN_OUTCOME");
        })().then(resolve,reject);
      });
      call.once("error",error => reject(signal.aborted ? new ToolGatewayError("TOOL_CANCELLED") :
        deadline.aborted ? new ToolGatewayError("TOOL_TIMEOUT") : new ToolGatewayError("UNKNOWN_OUTCOME",undefined,{ cause: error })));
      call.end(payload);
    });
    signal.throwIfAborted();
    return parseProjection(request,result);
  };
}
