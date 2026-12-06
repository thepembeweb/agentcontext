import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer as createIssuer,request } from "node:https";
import { createServer as createOrdinaryServer } from "node:http";
import { GitHubManagedStatus, apiContract, type GitHubManagement } from "@agentcontext/contracts";
import { expect, it, vi } from "vitest";
import { createGitHubManagementHttps } from "./management-https";
import { createGitHubManagementEdge } from "./management-edge";

const origin = "https://agentcontext.example.test";
const sessionToken = "s".repeat(43);
const csrfToken = "c".repeat(43);
const workspaceId = "workspace";
const connectorId = "setup";
const status = GitHubManagedStatus.parse({
  id: connectorId, ownership: { type: "workspace", organisationId: "organisation", workspaceId },
  authentication: "github-fine-grained-token", installationId: null, selected: [], setupRevision: 2, accessRevision: 1,
  progress: "selecting", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  credentialRevision: 0, expiresAt: Date.UTC(2026,0,2), verifiedAt: null, credentialStatus: "pending", verifiedRepositoryIds: [], sharesComplete: true,
    replacesId: null, replacementAvailable: false, shares: []
});

it("accepts protected PAT admission over TLS and rejects unsafe requests before the service sees the body", async () => {
  const psk = randomBytes(32);
  const tls = { maxVersion: "TLSv1.2" as const, ciphers: "PSK-AES128-GCM-SHA256" };
  const submitPat = vi.fn<GitHubManagement["submitPat"]>().mockResolvedValue(status);
  const unexpected = () => { throw new Error("Unexpected fixture operation"); };
  const service: GitHubManagement = { submitPat, list: unexpected, create: unexpected, inspect: unexpected, operate: unexpected };
  const server = createGitHubManagementHttps({ origin, ids: { next: () => "request" },
    tls: { ...tls, pskCallback: (_socket, name) => name === "fixture" ? psk : null },
    context: async (proof, write) => {
      expect(proof).toEqual({ sessionToken, csrfToken });
      expect(write).toBe(true);
      return { service };
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture did not bind");
  const ordinaryRequests: string[] = [];
  const ordinary = createOrdinaryServer((request,reply) => {
    ordinaryRequests.push(request.url ?? "");
    expect(request.headers["x-forwarded-proto"]).toBe("https");
    reply.writeHead(200).end("ordinary");
  });
  ordinary.listen(0,"127.0.0.1");
  await once(ordinary,"listening");
  const ordinaryAddress = ordinary.address();
  if (!ordinaryAddress || typeof ordinaryAddress === "string") throw new Error("Ordinary fixture did not bind");
  const path = apiContract.submitGitHubPat.path.replace(":connectorId", connectorId) + "?workspaceId=" + workspaceId;
  const fixtureClient = { ...tls, pskCallback: () => ({ identity: "fixture", psk }),checkServerIdentity: () => undefined };
  const issuedRequests: string[] = [];
  const issuer = createIssuer({ ...tls,pskCallback: (_socket,name) => name === "fixture" ? psk : null },(req,reply) => {
    issuedRequests.push(req.url ?? "");
    req.resume();
    reply.writeHead(200).end("issuer");
  });
  issuer.listen(0,"127.0.0.1");
  await once(issuer,"listening");
  const issuerAddress = issuer.address();
  if (!issuerAddress || typeof issuerAddress === "string") throw new Error("Issuer fixture did not bind");
  const edge = createGitHubManagementEdge({ origin,ordinaryOrigin: "http://127.0.0.1:"+ordinaryAddress.port,
    protectedOrigin: "https://127.0.0.1:"+address.port,protectedTls: fixtureClient,
    sessionOrigin: "https://127.0.0.1:"+issuerAddress.port,
    tls: { ...tls,pskCallback: (_socket,name) => name === "fixture" ? psk : null } });
  edge.listen(0,"127.0.0.1");
  await once(edge,"listening");
  const edgeAddress = edge.address();
  if (!edgeAddress || typeof edgeAddress === "string") throw new Error("Edge fixture did not bind");
  type Headers = Record<string, string>;
  const call = (url: string, body?: string, headers: Headers = {}) => new Promise<{ status: number | undefined; body: string; location?: string }>(
    (resolve, reject) => {
      // The loopback peers authenticate with an ephemeral TLS PSK.
      const req = request({ host: "127.0.0.1", port: edgeAddress.port, ...fixtureClient,
        method: body === undefined ? "GET" : "POST", path: url, agent: false,
        headers: { host: new URL(origin).host, origin, "content-type": "application/json", "x-csrf-token": csrfToken,
          cookie: "agentcontext_session=" + sessionToken, ...headers } }, res => {
        let output = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => { output += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, body: output, ...(res.headers.location && { location: res.headers.location }) }));
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end(body);
    }
  );
  try {
    const token = "github_pat_" + randomBytes(20).toString("hex");
    const body = JSON.stringify({ setupRevision: 1, accessRevision: 1, token });
    expect((await call(path, body, { origin: "https://wrong.example.test" })).status).toBe(403);
    expect((await call(path, body, { "x-csrf-token": "" })).status).toBe(403);
    expect((await call(path, body, { cookie: "" })).status).toBe(401);
    expect((await call(path, "X".repeat(8193))).status).toBe(413);
    expect((await call(path + "&workspaceId=other", body)).status).toBe(400);
    for (const invalid of [path.replace("github-setups","github%2Dsetups"),path.replace("/api/v1/","/api/v1//"),
      path.replace("/api/v1/","/api/v1/ordinary/../"),path.replace("protected-pat","anything"),
      "/internal/github/action"]) {
      expect((await call(invalid,body)).status).toBe(404);
    }
    expect(submitPat).not.toHaveBeenCalled();
    expect(ordinaryRequests).toEqual([]);
    const response = await call(path, body);
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ data: status });
    expect(response.body).not.toContain(token);
    expect(submitPat).toHaveBeenCalledExactlyOnceWith(workspaceId, connectorId, { setupRevision: 1, accessRevision: 1, token });

    submitPat.mockRejectedValueOnce(new Error(token));
    const failed = await call(path, body);
    expect(failed.status).toBe(500);
    expect(failed.body).not.toContain(token);

    const callback = await call("/github/setup?installation_id=30&state=" + "d".repeat(64) + "&next=https://wrong.example.test");
    expect(callback).toMatchObject({ status: 303, body: "", location: origin + "/#github-installation?state=" + "d".repeat(64) + "&installation_id=30" });
    expect(ordinaryRequests).toEqual([]);
    expect(await call("/api/v1/ordinary")).toMatchObject({ status: 200,body: "ordinary" });
    expect(ordinaryRequests).toEqual(["/api/v1/ordinary"]);
    expect(issuedRequests).toEqual([]);
    expect(await call(apiContract.login.path,"{}")).toMatchObject({ status: 200,body: "issuer" });
    expect(await call(apiContract.currentUser.path)).toMatchObject({ status: 200,body: "issuer" });
    expect((await call(apiContract.login.path)).status).toBe(404);
    expect((await call(apiContract.login.path.replace("/api/","/%61pi/"),"{}")).status).toBe(404);
    expect(issuedRequests).toEqual([apiContract.login.path,apiContract.currentUser.path]);
    expect(ordinaryRequests).toEqual(["/api/v1/ordinary"]);
  } finally {
    await Promise.all([edge,server,ordinary,issuer].map(listener => new Promise<void>(resolve => listener.close(() => resolve()))));
    psk.fill(0);
  }
}, 15_000);
