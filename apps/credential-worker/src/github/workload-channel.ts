import { createHash } from "node:crypto";
import { createServer,request as send,type ServerResponse } from "node:http";
import { CheckpointJsonDto,ToolAttemptOutcomeDto,ToolInvocationInputDto } from "@agentcontext/contracts/execution";
import { githubAgentReadId,githubDisclosureDecision,githubDisclosureRequest,githubReadCatalogue,githubReadLimits,
  githubRepositoryInventory,githubSnapshotLimits,githubSourceBatch } from "@agentcontext/contracts/github-reads";
import { internalId } from "@agentcontext/credential-management";
import type { Clock } from "@agentcontext/ports";
import type { ProtectedToolResult } from "@agentcontext/ports/execution";
import { z } from "zod";
import { credentialSessionProof } from "../session-proof";
import { authorised,boundedBody } from "../workload-channel-io";
import { githubInventoryRequest,githubRetrievalRequest,githubSnapshotRequest,githubToolReadRequest,githubIsolationCheck,
  type GitHubIsolationCheck,type GitHubOperationControl } from "./workload-requests";
import type { githubSourceAccess } from "./source-access";
import type { githubToolAccess } from "./tool-access";

export { credentialSessionProof } from "../session-proof";
export { githubIsolationChallenge,githubIsolationConfirmation } from "./workload-requests";

export const githubWorkloadPath = "/internal/github/action";
const path = githubWorkloadPath;
const maxRequestBytes = 32_768;
const maxReplyBytes = githubSnapshotLimits.bytes * 8;
const hex = z.string().regex(/^[a-f0-9]{64}$/u);
const readProof = credentialSessionProof.pick({ sessionToken: true });
const action = z.discriminatedUnion("operation",[
  z.object({ operation: z.literal("health") }).strict(),
  z.object({ operation: z.literal("isolation"),proof: credentialSessionProof,check:githubIsolationCheck }).strict(),
  z.object({ operation: z.literal("execute"),proof: credentialSessionProof,input: githubToolReadRequest }).strict(),
  z.object({ operation: z.literal("retrieve"),proof: credentialSessionProof,input: githubRetrievalRequest }).strict(),
  z.object({ operation: z.literal("disclose"),proof: readProof,input: githubDisclosureRequest }).strict(),
  z.object({ operation: z.literal("inventory"),proof: readProof,input: githubInventoryRequest }).strict(),
  z.object({ operation: z.literal("snapshot"),proof: credentialSessionProof,input: githubSnapshotRequest }).strict()
]);
const envelope = z.object({
  deploymentDigest: hex,scopeDigest: hex,organisationId: internalId,
  deadline: z.number().int().positive().safe(),action
}).strict();
const health = z.object({ bootNonce: hex,stage: z.enum(["bootstrap","operational","withdrawn"]) }).strict();
const protectedResult = z.object({
  approvalId: internalId.optional(),argumentHash: hex,tool: githubRetrievalRequest.shape.tool,
  connectorId: internalId,resource: ToolInvocationInputDto.shape.resource.unwrap(),
  attemptId: githubToolReadRequest.shape.receipt.shape.attemptId,value: z.unknown()
}).strict();
type Action = z.output<typeof action>;
type Operate = Exclude<Action,{ operation: "health" | "isolation" }>;
type SessionProof = z.output<typeof credentialSessionProof>;
type Health = z.output<typeof health>;
type Retrieval = z.output<typeof githubRetrievalRequest>;
type Tools = Pick<ReturnType<typeof githubToolAccess>,"execute" | "retrieve" | "disclose">;
type Sources = Pick<ReturnType<typeof githubSourceAccess>,"inventory" | "snapshot">;

export interface GitHubWorkloadSettings {
  socketPath: string;
  token: string;
  authenticationDigest: string;
  deploymentDigest: string;
  scopeDigest: string;
  organisationId: string;
  agentWorkspaceId: string;
  knowledgeWorkspaceId: string;
}
const unavailable = () => new Error("Protected GitHub channel unavailable");

export class GitHubWorkloadDenied extends Error {
  constructor() { super("Protected GitHub channel unavailable"); }
}

function settings(value: GitHubWorkloadSettings) {
  const { socketPath,token,authenticationDigest,deploymentDigest,scopeDigest,organisationId,agentWorkspaceId,knowledgeWorkspaceId } = value;
  if ((!socketPath.startsWith("/") && !socketPath.startsWith("\\\\.\\pipe\\")) ||
    ![token,authenticationDigest,deploymentDigest,scopeDigest].every(item => hex.safeParse(item).success) ||
    ![organisationId,agentWorkspaceId,knowledgeWorkspaceId].every(item => internalId.safeParse(item).success) ||
    createHash("sha256").update(token).digest("hex") !== authenticationDigest) throw unavailable();
  return Object.freeze({ ...value });
}

function parseExecution(result: unknown, attemptId: string) {
  const parsed = ToolAttemptOutcomeDto.parse(result);
  if (parsed.effect !== "completed" || parsed.resultRef !== "tool:"+attemptId || parsed.externalRef !== undefined) throw unavailable();
  return parsed;
}

function parseRetrieval(result: unknown, input: Retrieval): ProtectedToolResult {
  const parsed = protectedResult.parse(result);
  if (parsed.tool.id !== input.tool.id || !githubAgentReadId(parsed.tool.id) ||
    parsed.attemptId !== input.receipt.attemptId || parsed.connectorId !== input.connectorId ||
    parsed.resource.region !== undefined || parsed.resource.members !== undefined) throw unavailable();
  const value = githubReadCatalogue[parsed.tool.id].result.parse(parsed.value);
  if (String(value.repositoryId) !== parsed.resource.id) throw unavailable();
  const { approvalId,...binding } = parsed;
  return { ...binding,...(approvalId !== undefined && { approvalId }),value: CheckpointJsonDto.parse(value) };
}

function parseInventory(value: unknown, connectorId: string) {
  const parsed = githubRepositoryInventory.parse(value);
  if (parsed.connectorId !== connectorId) throw unavailable();
  return parsed;
}

function respond(reply: ServerResponse,status: number,value: unknown) {
  const body = JSON.stringify(value), bytes = Buffer.byteLength(body);
  if (bytes > maxReplyBytes) throw unavailable();
  reply.writeHead(status,{ "content-type": "application/json","content-length": bytes,"cache-control": "no-store",connection: "close" });
  reply.end(body);
}

export function protectedGitHubServer(options: GitHubWorkloadSettings,clock: Clock,runtime: {
  health(): Health;
  current(input: Operate): boolean;
  authorityDenied?(error:unknown): boolean;
  isolate?(proof:SessionProof,check:GitHubIsolationCheck,control:GitHubOperationControl): Promise<{ status:200 | 403;body:unknown }>;
  tools: Tools;
  sources: Sources;
}) {
  const config = settings(options);
  function allowed(input: Operate) {
    const workspace = input.input.workspaceId;
    const inScope = input.operation === "inventory" ? workspace === config.knowledgeWorkspaceId || workspace === config.agentWorkspaceId :
      workspace === (input.operation === "snapshot" ? config.knowledgeWorkspaceId : config.agentWorkspaceId);
    return inScope &&
      (!("organisationId" in input.input) || input.input.organisationId === config.organisationId) &&
      runtime.health().stage === "operational" && runtime.current(input);
  }
  async function dispatch(input: Operate,control: GitHubOperationControl) {
    switch (input.operation) {
      case "execute": return parseExecution(await runtime.tools.execute(input.proof,input.input,control),input.input.receipt.attemptId);
      case "retrieve": return parseRetrieval(await runtime.tools.retrieve(input.proof,input.input,control),input.input);
      case "disclose": return githubDisclosureDecision.parse(await runtime.tools.disclose(input.proof,input.input,control));
      case "inventory": return parseInventory(await runtime.sources.inventory(input.proof,input.input,control),input.input.connectorId);
      case "snapshot": return githubSourceBatch.parse(await runtime.sources.snapshot(input.proof,input.input,control));
    }
  }
  const server = createServer({ requestTimeout: githubReadLimits.actionMs,headersTimeout: 5_000,maxHeaderSize: 4096 },
    async (incoming,reply) => {
      const deny = (status: number) => respond(reply,status,{ failure: "unavailable" });
      if (incoming.method !== "POST" || incoming.url !== path || incoming.headers.origin !== undefined ||
        incoming.headers.cookie !== undefined || incoming.headers["sec-fetch-site"] !== undefined ||
        !authorised(incoming.headers.authorization,config.token)) return deny(404);
      const size = Number(incoming.headers["content-length"]);
      if (!Number.isInteger(size) || size < 1 || size > maxRequestBytes || incoming.headers["transfer-encoding"] !== undefined ||
        incoming.headers["content-type"] !== "application/json") return deny(400);

      const disconnected = new AbortController();
      reply.once("close",() => disconnected.abort());
      try {
        const body = envelope.parse(await boundedBody(incoming,maxRequestBytes));
        if (body.deploymentDigest !== config.deploymentDigest || body.scopeDigest !== config.scopeDigest ||
          body.organisationId !== config.organisationId) return deny(403);
        const milliseconds = body.deadline-clock.now().getTime();
        if (milliseconds < 1 || milliseconds > githubReadLimits.actionMs) return deny(403);
        if (body.action.operation === "health") return respond(reply,200,health.parse(runtime.health()));
        const cancellation = AbortSignal.any([disconnected.signal,AbortSignal.timeout(milliseconds)]);
        cancellation.throwIfAborted();
        if (body.action.operation === "isolation") {
          if (!runtime.isolate || runtime.health().stage !== "bootstrap") return deny(403);
          const result = await runtime.isolate(body.action.proof,body.action.check,{ deadline:body.deadline,cancellation });
          if (cancellation.aborted || runtime.health().stage !== "bootstrap" || clock.now().getTime() >= body.deadline) return deny(409);
          return respond(reply,result.status,result.body);
        }
        if (!allowed(body.action)) return deny(403);
        const result = await dispatch(body.action,{ deadline: body.deadline,cancellation });
        if (cancellation.aborted || !allowed(body.action) || clock.now().getTime() >= body.deadline) return deny(403);
        return respond(reply,200,result);
      } catch (error) {
        if (!reply.destroyed && !reply.headersSent) deny(runtime.authorityDenied?.(error) ? 403 : 409);
      }
    });
  server.maxConnections = 32;
  server.setTimeout(githubReadLimits.actionMs,socket => socket.destroy());
  return server;
}

export function protectedGitHubClient(options: GitHubWorkloadSettings,clock: Clock) {
  const config = settings(options);
  async function call(input: z.input<typeof action>, control: GitHubOperationControl,expectedStatus = 200) {
    const duration = Math.min(githubReadLimits.actionMs,control.deadline-clock.now().getTime());
    if (!Number.isSafeInteger(duration) || duration < 1) throw unavailable();
    const signal = AbortSignal.any([AbortSignal.timeout(duration),...(control.cancellation ? [control.cancellation] : [])]);
    signal.throwIfAborted();
    const payload = JSON.stringify(envelope.parse({
      deploymentDigest: config.deploymentDigest,scopeDigest: config.scopeDigest,organisationId: config.organisationId,
      deadline: Math.min(control.deadline,clock.now().getTime()+duration),action: input
    }));
    const size = Buffer.byteLength(payload);
    if (size > maxRequestBytes) throw unavailable();
    return new Promise<unknown>((resolve,reject) => {
      const request = send({ socketPath: config.socketPath,path,method: "POST",agent: false,signal,
        headers: { authorization: "Bearer "+config.token,"content-type": "application/json","content-length": size } },reply => {
        if (reply.headers["content-type"] !== "application/json" ||
            (reply.statusCode !== expectedStatus && reply.statusCode !== 403)) {
          reply.resume();
          reject(unavailable());
          return;
        }
        void boundedBody(reply,maxReplyBytes).then(result => {
          if (signal.aborted) reject(unavailable());
          else if (reply.statusCode === expectedStatus) resolve(result);
          else if (z.object({ failure:z.literal("unavailable") }).strict().safeParse(result).success) reject(new GitHubWorkloadDenied());
          else reject(unavailable());
        },() => reject(unavailable()));
      });
      request.once("error",() => reject(unavailable()));
      request.end(payload);
    });
  }
  return {
    async health(control: GitHubOperationControl) { return health.parse(await call({ operation: "health" },control)); },
    isolation(proof: SessionProof,check: z.input<typeof githubIsolationCheck>,control:GitHubOperationControl,expectedStatus:200 | 403 = 200) {
      return call({ operation:"isolation",proof,check },control,expectedStatus);
    },
    async execute(proof: z.input<typeof credentialSessionProof>,input: z.input<typeof githubToolReadRequest>,control: GitHubOperationControl) {
      return parseExecution(await call({ operation: "execute",proof,input },control),input.receipt.attemptId);
    },
    async retrieve(proof: z.input<typeof credentialSessionProof>,input: Retrieval,control: GitHubOperationControl) {
      return parseRetrieval(await call({ operation: "retrieve",proof,input },control),input);
    },
    async disclose(proof: z.input<typeof readProof>,input: z.input<typeof githubDisclosureRequest>,control: GitHubOperationControl) {
      return githubDisclosureDecision.parse(await call({ operation: "disclose",proof,input },control));
    },
    async inventory(proof: z.input<typeof readProof>,input: z.input<typeof githubInventoryRequest>,control: GitHubOperationControl) {
      return parseInventory(await call({ operation: "inventory",proof,input },control),input.connectorId);
    },
    async snapshot(proof: z.input<typeof credentialSessionProof>,input: z.input<typeof githubSnapshotRequest>,control: GitHubOperationControl) {
      return githubSourceBatch.parse(await call({ operation: "snapshot",proof,input },control));
    }
  };
}
