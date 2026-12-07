import { createHash,randomUUID } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,expect,it,vi } from "vitest";
import { protectedGitHubClient,protectedGitHubServer } from "./workload-channel";

const token = "1".repeat(64);
const authenticationDigest = (value: string) => createHash("sha256").update(value).digest("hex");
const clock = { now: () => new Date(1000) };
const control = { deadline: 2000 };
const proof = { sessionToken: "s".repeat(43),csrfToken: "c".repeat(43) };
const invocationId = "f".repeat(64);
const input = {
  organisationId: "engineering",workspaceId: "agents",principalId: "person",sessionId: "session",
  tool: { id: "github.repository.get",version: 1 as const },connectorId: "approved",credentialRevision: 1,
  arguments: { repositoryId: 60 },
  receipt: { invocationId,attemptId: invocationId+":a1",ordinal: 1,
    fence: { executionId: "execution",simulationGeneration: 1,leaseId: "lease",workerId: "worker",fencingToken: 1 } }
};
const outcome = { effect: "completed" as const,resultRef: "tool:"+input.receipt.attemptId };
let server: ReturnType<typeof protectedGitHubServer> | undefined;

afterEach(async () => {
  if (server) await new Promise<void>((resolve,reject) => server!.close(error => error ? reject(error) : resolve()));
  server = undefined;
});

async function fixture() {
  const socketPath = process.platform === "win32" ? "\\\\.\\pipe\\ac-github-"+randomUUID() : join(tmpdir(),"ac-github-"+randomUUID()+".sock");
  const settings = { socketPath,token,authenticationDigest: authenticationDigest(token),organisationId: "engineering",
    scopeDigest: "2".repeat(64),deploymentDigest: "3".repeat(64),agentWorkspaceId: "agents",knowledgeWorkspaceId: "knowledge" };
  let stage: "bootstrap" | "operational" | "withdrawn" = "bootstrap";
  const execute = vi.fn(async (..._args: Parameters<Parameters<typeof protectedGitHubServer>[2]["tools"]["execute"]>) => outcome);
  const unexpected = async () => { throw new Error("fixture operation unavailable"); };
  server = protectedGitHubServer(settings,clock,{
    health: () => ({ bootNonce: "4".repeat(64),stage }),
    current: ({ input }) => !("connectorId" in input) || (input.connectorId === "approved" &&
      (!("arguments" in input) || input.arguments.repositoryId === 60)),
    tools: { execute,retrieve: unexpected,disclose: unexpected },
    sources: { inventory: unexpected,snapshot: unexpected }
  });
  server.listen(socketPath);
  await once(server,"listening");
  return { settings,execute,stage: (value: typeof stage) => { stage = value; },client: protectedGitHubClient(settings,clock) };
}

it("starts in authenticated bootstrap and checks current phase before and after dispatch",async () => {
  const f = await fixture();
  await expect(f.client.health(control)).resolves.toEqual({ bootNonce: "4".repeat(64),stage: "bootstrap" });
  await expect(f.client.execute(proof,input,control)).rejects.toThrow("channel unavailable");
  expect(f.execute).not.toHaveBeenCalled();
  f.stage("operational");
  await expect(f.client.execute(proof,input,control)).resolves.toEqual(outcome);
  expect(f.execute).toHaveBeenCalledExactlyOnceWith(proof,input,{ deadline: control.deadline,cancellation: expect.any(AbortSignal) });
  f.execute.mockImplementationOnce(async () => { f.stage("withdrawn"); return outcome; });
  await expect(f.client.execute(proof,input,control)).rejects.toThrow("channel unavailable");
  await expect(f.client.execute(proof,input,control)).rejects.toThrow("channel unavailable");
  expect(f.execute).toHaveBeenCalledTimes(2);
});

it("rejects the wrong workload token, deployment, scope, organisation, workspace, connector and repository",async () => {
  const f = await fixture();
  f.stage("operational");
  const wrongToken = "8".repeat(64);
  for (const settings of [
    { ...f.settings,token: wrongToken,authenticationDigest: authenticationDigest(wrongToken) },
    { ...f.settings,deploymentDigest: "5".repeat(64) }, { ...f.settings,scopeDigest: "5".repeat(64) },
    { ...f.settings,organisationId: "other" }
  ]) await expect(protectedGitHubClient(settings,clock).execute(proof,input,control)).rejects.toThrow();
  for (const denied of [{ ...input,workspaceId: "knowledge" },{ ...input,connectorId: "other" },
    { ...input,arguments: { repositoryId: 61 } }]) await expect(f.client.execute(proof,denied,control)).rejects.toThrow();
  expect(f.execute).not.toHaveBeenCalled();
});

it("rejects browser headers and wrong methods or lengths on the physical channel",async () => {
  const f = await fixture();
  f.stage("operational");
  async function status(method: string, headers: Record<string,string>) {
    return new Promise<number | undefined>((resolve,reject) => {
      const req = request({ socketPath: f.settings.socketPath,path: "/internal/github/action",method,headers },reply => {
        reply.resume();
        resolve(reply.statusCode);
      });
      req.once("error",reject);
      req.end();
    });
  }
  const authorized = { authorization: "Bearer "+token,"content-type": "application/json" };
  expect(await status("POST",{})).toBe(404);
  expect(await status("GET",authorized)).toBe(404);
  expect(await status("POST",{ ...authorized,origin: "https://example.test" })).toBe(404);
  expect(await status("POST",{ ...authorized,"content-length": "32769" })).toBe(400);
  expect(f.execute).not.toHaveBeenCalled();
});

it("rejects stale deadlines and substituted result references",async () => {
  const f = await fixture();
  f.stage("operational");
  await expect(f.client.execute(proof,input,{ deadline: 1000 })).rejects.toThrow();
  expect(f.execute).not.toHaveBeenCalled();
  f.execute.mockResolvedValueOnce({ ...outcome,resultRef: "tool:other" });
  await expect(f.client.execute(proof,input,control)).rejects.toThrow("channel unavailable");
  expect(f.execute).toHaveBeenCalledOnce();
});
