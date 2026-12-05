import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PersistenceError } from "@agentcontext/adapters-mongodb";
import { lambdaResource, lambdaSdkDataset } from "@agentcontext/domain";
import type { ProtectedReadRequest } from "@agentcontext/ports/execution";
import { protectedAwsClient, protectedAwsServer } from "./aws-workload-channel";
import { probeBootstrapChannel } from "./aws-acceptance-isolation";
import { acceptancePlan } from "@agentcontext/credential-worker/aws-acceptance-plan";

const root = process.platform === "win32" ? "\\\\.\\pipe\\" : tmpdir() + "/";
const clock = { now: () => new Date() };
const actor = { organisationId: "org",workspaceId: "workspace",principalId: "user",sessionId: "session" };
const target = "arn:aws:lambda:af-south-1:123456789012:function:allowed";
const region = "af-south-1";
const invocationId = "1".repeat(64);
const input: ProtectedReadRequest = {
  tool: { id: "lambda-config",version: 2 },
  receipt: { invocationId,attemptId: invocationId+":a1",ordinal: 1,
    fence: { executionId: "execution",simulationGeneration: 1,leaseId: "lease",workerId: "worker",fencingToken: 1 } },
  args: { resourceId: target,region },resource: { id: target,region },connectorId: "connector",
  observedAt: "2026-08-13T10:00:00.000Z",timeoutMs: 1_000
};
const success = { issueProof: "a".repeat(64),seal: { schemaVersion: 1,revision: 2,issuedAt: 10,expiresAt: 100,
  signature: "a".repeat(86) },value: {
  synthetic: false,dataset: lambdaSdkDataset,tool: input.tool,observedAt: input.observedAt,resource: lambdaResource(target,region),
  configuration: { architecture: null,runtime: null,memoryMb: 128,timeoutSeconds: 10,ephemeralStorageMb: null,
    lastModified: null,functionVersion: "$LATEST",reservedConcurrency: null }
} };
let server: ReturnType<typeof protectedAwsServer> | undefined;
afterEach(async () => {
  if (server) await new Promise<void>((resolve,reject) => server!.close(error => error ? reject(error) : resolve()));
  server = undefined;
});
async function start(dispatch = vi.fn(async (..._args: Parameters<Parameters<typeof protectedAwsServer>[2]>) => success),
  deployment?: Parameters<typeof protectedAwsServer>[3]) {
  const socketPath = process.platform === "win32" ? root + randomUUID() : join(tmpdir(),"ac-" + randomUUID() + ".sock");
  const settings = { socketPath,scopeDigest: "1".repeat(64),token: "2".repeat(64) };
  server = protectedAwsServer(settings,clock,dispatch,deployment);
  await new Promise<void>((resolve,reject) => { server!.once("error",reject); server!.listen(socketPath,resolve); });
  return { settings,dispatch,client: protectedAwsClient(settings,clock,actor) };
}

describe("private AWS workload channel",() => {
  it("probes real bootstrap denials and dispatches only while enabled",async () => {
    let stage: "bootstrap" | "enabled" | "withdrawn" = "bootstrap";
    const plan = acceptancePlan.parse({ schemaVersion: 1,baselineSha: "a".repeat(40),candidateSha: "b".repeat(40),
      deploymentId: "test",namespace: "test",database: "ac_m68e_test",organisationId: actor.organisationId,workspaceId: actor.workspaceId,
      connectorId: input.connectorId,account: "123456789012",partition: "aws",dedicatedNonProduction: true,region,
      workloadPrincipal: "arn:aws:iam::987654321098:role/test",workloadRoleId: "AROA"+"A".repeat(17),
      customerRoleArn: "arn:aws:iam::123456789012:role/agentcontext/AgentContext-"+"c".repeat(40),customerRoleId: "AROA"+"B".repeat(17),
      provider: { type: "mongodb",deployment: "test" },approvedFunctions: [target],excludedFunction: target+"-excluded",
      maximumProviderRequests: 100,maximumCostUsdMicros: 5000,maximumDurationSeconds: 100,maximumObservationAttempts: 2,
      observationIntervalSeconds: 5 });
    const deploymentDigest = "3".repeat(64), bootNonce = "4".repeat(64);
    const f = await start(undefined,{ health: () => ({ deploymentDigest,bootNonce,stage }),
      inScope: (who,read) => who.organisationId === actor.organisationId && who.workspaceId === actor.workspaceId &&
        read.connectorId === input.connectorId && read.resource.id === target });
    const evidence = await probeBootstrapChannel(f.settings,plan,deploymentDigest,Date.now());
    expect(evidence).toMatchObject({ stage: "bootstrap",bootNonce });
    expect(Object.values(evidence.active)).toEqual(Array(12).fill("denied"));
    expect(f.dispatch).not.toHaveBeenCalled();
    stage = "enabled";
    await expect(f.client(input,new AbortController().signal)).resolves.toEqual(success);
    stage = "withdrawn";
    await expect(f.client(input,new AbortController().signal)).rejects.toMatchObject({ reason: "TOOL_PERMISSION" });
    expect(f.dispatch).toHaveBeenCalledOnce();
  });
  it("delivers an exact bounded projection to an authenticated client",async () => {
    const f = await start();
    await expect(f.client(input,new AbortController().signal)).resolves.toEqual(success);
    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(f.dispatch.mock.calls[0]?.slice(0,2)).toEqual([actor,{ ...input,timeoutMs: expect.any(Number) }]);
  });
  it("denies missing or wrong channel identity, a wrong deployment and browser requests",async () => {
    const f = await start();
    const signal = new AbortController().signal;
    await expect(protectedAwsClient({ ...f.settings,token: "9".repeat(64) },clock,actor)(input,signal))
      .rejects.toMatchObject({ reason: "TOOL_PERMISSION" });
    await expect(protectedAwsClient({ ...f.settings,scopeDigest: "9".repeat(64) },clock,actor)(input,signal))
      .rejects.toMatchObject({ reason: "INVALID_ARGUMENTS" });
    for (const headers of [{}, { origin: "https://example.test",authorization: "Bearer "+f.settings.token }]) {
      const status = await new Promise<number | undefined>((resolve,reject) => {
        const call = request({ socketPath: f.settings.socketPath,method: "POST",path: "/internal/aws/read",headers },reply => {
          reply.resume(); resolve(reply.statusCode);
        });
        call.once("error",reject);
        call.end();
      });
      expect(status).toBe(404);
    }
    expect(f.dispatch).not.toHaveBeenCalled();
  });
  it("rejects an over-size request and unexpected tool without dispatch",async () => {
    const f = await start();
    const signal = new AbortController().signal;
    await expect(f.client({ ...input,tool: { ...input.tool,version: 99 } },signal)).rejects.toMatchObject({ reason: "INVALID_ARGUMENTS" });
    const status = await new Promise<number | undefined>((resolve,reject) => {
      const call = request({ socketPath: f.settings.socketPath,method: "POST",path: "/internal/aws/read",
        headers: { authorization: "Bearer "+f.settings.token,"content-type": "application/json","content-length": 40_000 } },reply => {
        reply.resume(); resolve(reply.statusCode);
      });
      call.once("error",reject);
      call.end();
    });
    expect(status).toBe(400);
    expect(f.dispatch).not.toHaveBeenCalled();
  });
  it("rejects stale deadlines and maps canonical denial without forwarding the cause",async () => {
    const f = await start(vi.fn(async () => { throw new PersistenceError("not_found"); }));
    const stale = protectedAwsClient(f.settings,{ now: () => new Date(Date.now()-10_000) },actor);
    await expect(stale(input,new AbortController().signal)).rejects.toMatchObject({ reason: "TOOL_TIMEOUT" });
    expect(f.dispatch).not.toHaveBeenCalled();
    await expect(f.client(input,new AbortController().signal)).rejects.toMatchObject({ reason: "TOOL_PERMISSION" });
  });
  it("cancels in-flight work when the protected socket client disconnects",async () => {
    const controller = new AbortController();
    let acknowledge!: () => void;
    const seen = new Promise<void>(done => { acknowledge = done; });
    const f = await start(vi.fn(async (_actor,_input,_deadline,signal) => {
      const stopped = new Promise<never>((_done,reject) => signal.addEventListener("abort",() => reject(new Error()),{ once: true }));
      acknowledge();
      return stopped;
    }));
    const pending = f.client(input,controller.signal);
    await seen;
    const workerSignal = f.dispatch.mock.calls[0]![3];
    const cancelled = new Promise<void>(done => workerSignal.addEventListener("abort",() => done(),{ once: true }));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ reason: "TOOL_CANCELLED" });
    await cancelled;
  });
});
