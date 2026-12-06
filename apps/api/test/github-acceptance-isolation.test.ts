import { createHash,randomUUID } from "node:crypto";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect,it,vi } from "vitest";
import { protectedGitHubServer } from "@agentcontext/credential-worker/github-workload-channel";
import { probeGitHubBootstrapChannel } from "../src/github-acceptance-isolation";

it("reports only observed bootstrap denials and rejects an unavailable listener",async () => {
  const socketPath = process.platform === "win32" ? "\\\\.\\pipe\\github-acceptance-"+randomUUID() : join(tmpdir(),"github-acceptance-"+randomUUID()+".sock");
  const token = "1".repeat(64);
  const settings = { socketPath,token,authenticationDigest: createHash("sha256").update(token).digest("hex"),
    deploymentDigest: "2".repeat(64),scopeDigest: "3".repeat(64),organisationId: "fixture",
    agentWorkspaceId: "agents",knowledgeWorkspaceId: "knowledge" };
  const clock = { now: () => new Date("2027-01-01T00:00:00Z") };
  const dispatch = vi.fn(async () => { throw new Error("Unexpected dispatch"); });
  const server = protectedGitHubServer(settings,clock,{
    health: () => ({ stage: "bootstrap",bootNonce: "4".repeat(64) }),current: () => true,
    tools: { execute: dispatch,retrieve: dispatch,disclose: dispatch },
    sources: { inventory: dispatch,snapshot: dispatch }
  });
  server.listen(socketPath);
  await once(server,"listening");
  try {
    const result = await probeGitHubBootstrapChannel(settings,clock,60,61);
    expect(result).toMatchObject({ deploymentDigest: settings.deploymentDigest,scopeDigest: settings.scopeDigest,bootNonce: "4".repeat(64) });
    expect(Object.values(result.active)).toEqual(Array<string>(14).fill("denied"));
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
  }
  await expect(probeGitHubBootstrapChannel(settings,clock,60,61)).rejects.toThrow();
});
