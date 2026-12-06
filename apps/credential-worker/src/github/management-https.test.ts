import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { request } from "node:https";
import { GitHubManagedStatus, apiContract, type GitHubManagement } from "@agentcontext/contracts";
import { expect, it, vi } from "vitest";
import { createGitHubManagementHttps } from "./management-https";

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
  const path = apiContract.submitGitHubPat.path.replace(":connectorId", connectorId) + "?workspaceId=" + workspaceId;
  const fixtureClient = { ...tls, pskCallback: () => ({ identity: "fixture", psk }) };
  type Headers = Record<string, string>;
  const call = (url: string, body?: string, headers: Headers = {}) => new Promise<{ status: number | undefined; body: string; location?: string }>(
    (resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: address.port, ...fixtureClient,
        // This loopback peer is authenticated by the ephemeral PSK instead of an X.509 certificate.
        checkServerIdentity: () => undefined,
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
    expect(submitPat).not.toHaveBeenCalled();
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
  } finally {
    server.close();
    await once(server, "close");
    psk.fill(0);
  }
}, 15_000);
