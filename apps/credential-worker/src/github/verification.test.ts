import { generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { GitHubMaterial } from "./authentication";
import type { GitHubFetch } from "./transport";
import { GitHubVerification } from "./verification";

const now = Date.parse("2026-12-04T10:00:00Z");
const clock = { now: () => new Date(now) };
const app = { authentication: "github-installation", appId: 20, clientId: "Iv1.m69", installationId: 30, accountId: 40 } as const;
const personal = { authentication: "github-fine-grained-token", userId: 50, accountId: 40 } as const;
const authority = () => ({ assertCurrent: vi.fn(async () => {}) });
const installation = {
  id: 30, app_id: 20, target_id: 40, target_type: "Organization",
  account: { id: 40, login: "checkout" }, suspended_at: null,
  permissions: { metadata: "read", contents: "write" }
};
const repo = (id: number, ownerId = 40, name = "checkout-docs") => ({
  id, owner: { login: "checkout", id: ownerId }, name, visibility: "private",
  default_branch: "main", archived: false
});
const page = (rows: object[], link?: string) => Response.json(rows, link ? { headers: { link } } : undefined);
const apparentNext = '<https://elsewhere.invalid/steal?page=987>; rel="next"';

function tokenReply(permissions: object, expiration = now + 3_600_000) {
  return Response.json({
    permissions, token: "ghs_" + randomBytes(24).toString("hex"), expires_at: new Date(expiration).toISOString()
  }, { status: 201 });
}
function pat(): GitHubMaterial {
  return { authentication: personal.authentication, token: "github_pat_" + randomBytes(24).toString("hex") };
}
function fixture(...replies: Response[]) {
  const send = vi.fn<GitHubFetch>(async () => {
    const next = replies.shift();
    if (!next) throw new Error("unexpected request");
    return next;
  });
  return { send, adapter: new GitHubVerification(send, clock) };
}
const route = (send: ReturnType<typeof fixture>["send"], call: number) => send.mock.calls[call]?.[0].pathname;
function body(send: ReturnType<typeof fixture>["send"], call: number): unknown {
  const payload = send.mock.calls[call]?.[1].body;
  return typeof payload === "string" ? JSON.parse(payload) as unknown : undefined;
}

let key: GitHubMaterial;
let publicKey: ReturnType<typeof generateKeyPairSync>["publicKey"];
beforeAll(() => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  publicKey = pair.publicKey;
  key = { authentication: app.authentication, privateKey: pair.privateKey.export({ type: "pkcs1", format: "pem" }).toString() };
});

describe("GitHub installation verification", () => {
  it("signs a short app JWT and projects only safe repository metadata", async () => {
    const { adapter, send } = fixture(Response.json(installation), tokenReply({ metadata: "read" }),
      Response.json({ repositories: [{ ...repo(60), download_url: "https://elsewhere.invalid/" }] }));
    const access = authority();
    const result = await adapter.discoverRepositories(app, key, 1, access);

    const first = send.mock.calls[0]!;
    const header = new Headers(first[1].headers).get("authorization") ?? "";
    const [unsignedHeader, claims, signature] = header.slice("Bearer ".length).split(".");
    expect(first[0].origin).toBe("https://api.github.com");
    expect(route(send, 0)).toBe("/app/installations/30");
    expect(first[1].redirect).toBe("error");
    expect(JSON.parse(Buffer.from(unsignedHeader!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({
      iss: app.clientId, iat: now / 1000 - 60, exp: now / 1000 + 480
    });
    expect(verify("RSA-SHA256", Buffer.from(unsignedHeader + "." + claims), publicKey, Buffer.from(signature!, "base64url"))).toBe(true);
    expect(body(send, 1)).toEqual({ permissions: { metadata: "read" } });
    expect(route(send, 2)).toBe("/installation/repositories");
    expect(access.assertCurrent).toHaveBeenCalledTimes(4);
    expect(result).toEqual({
      repositories: [{
        id: 60, owner: "checkout", ownerId: 40, name: "checkout-docs", fullName: "checkout/checkout-docs",
        visibility: "private", defaultBranch: "main", archived: false
      }],
      nextPage: null
    });
  });

  it("mints read-only authority for exactly the selected repository IDs", async () => {
    const { adapter, send } = fixture(Response.json(installation), tokenReply({ metadata: "read", contents: "read" }),
      Response.json({ repositories: [repo(61), repo(60)] }));
    await expect(adapter.verifyRepositories(app, key, [60, 61], authority())).resolves.toEqual([
      { providerResourceId: "60", region: null, capability: "read" },
      { providerResourceId: "61", region: null, capability: "read" }
    ]);
    expect(body(send, 1)).toEqual({ repository_ids: [60, 61], permissions: { metadata: "read", contents: "read" } });
  });

  it.each([
    [{ ...installation, account: { id: 99, login: "checkout" } }, "installation-inaccessible"],
    [{ ...installation, app_id: 21 }, "installation-inaccessible"],
    [{ ...installation, id: 31 }, "installation-inaccessible"],
    [{ ...installation, suspended_at: "2026-12-04T00:00:00Z" }, "installation-suspended"],
    [{ ...installation, permissions: { metadata: "read" } }, "insufficient-permissions"]
  ])("denies an unverified installation before token issuance (%#)", async (upstream, code) => {
    const { adapter, send } = fixture(Response.json(upstream));
    await expect(adapter.verifyRepositories(app, key, [60], authority())).rejects.toMatchObject({ code });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ metadata: "read", contents: "write" }, now + 10_000],
    [{ metadata: "read", contents: "read", issues: "read" }, now + 10_000],
    [{ metadata: "read", contents: "read" }, now]
  ])("rejects oversized permission grants and expired tokens before repository discovery (%#)", async (permissions, expiration) => {
    const { adapter, send } = fixture(Response.json(installation), tokenReply(permissions, expiration));
    await expect(adapter.verifyRepositories(app, key, [60], authority())).rejects.toMatchObject({ code: "malformed-response" });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([[repo(60), repo(61)], [repo(61)], [repo(60, 99)]])(
    "rejects a scoped listing that does not match the selected IDs or owner (%#)",
    async (...rows) => {
      const { adapter } = fixture(Response.json(installation), tokenReply({ metadata: "read", contents: "read" }),
        Response.json({ repositories: rows }));
      await expect(adapter.verifyRepositories(app, key, [60], authority())).rejects.toBeInstanceOf(Error);
    }
  );

  it("does not retry ambiguous token issuance", async () => {
    const { adapter, send } = fixture(Response.json(installation), new Response(null, { status: 503 }));
    await expect(adapter.discoverRepositories(app, key, 1, authority())).rejects.toMatchObject({ code: "unavailable" });
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("GitHub fine-grained PAT verification", () => {
  it("rejects classic PATs, mismatched authentication and invalid selections before dispatch", async () => {
    const { adapter, send } = fixture();
    const classic = { authentication: personal.authentication, token: "ghp_" + randomBytes(24).toString("hex") } as const;
    await expect(adapter.discoverRepositories(personal, classic, 1, authority())).rejects.toMatchObject({ code: "invalid-credential" });
    await expect(adapter.discoverRepositories(app, pat(), 1, authority())).rejects.toMatchObject({ code: "invalid-credential" });
    await expect(adapter.verifyRepositories(personal, pat(), [60, 60], authority())).rejects.toMatchObject({ code: "invalid-configuration" });
    expect(send).not.toHaveBeenCalled();
  });

  it("pins authenticated identity and discovers only the approved owning account", async () => {
    const { adapter, send } = fixture(Response.json({ id: 50, login: "member" }),
      page([repo(60), repo(61, 99)], apparentNext));
    const result = await adapter.discoverRepositories(personal, pat(), 2, authority());
    expect(route(send, 0)).toBe("/user");
    expect(route(send, 1)).toBe("/user/repos");
    expect(send.mock.calls[1]![0].searchParams.get("page")).toBe("2");
    expect(result.repositories.map(row => row.id)).toEqual([60]);
    expect(result.nextPage).toBe(3);

    const wrongUser = fixture(Response.json({ id: 51, login: "member" }));
    await expect(wrongUser.adapter.discoverRepositories(personal, pat(), 1, authority())).rejects.toMatchObject({ code: "invalid-credential" });
    expect(wrongUser.send).toHaveBeenCalledTimes(1);
  });

  it("verifies stable identity and contents permission on a selected repository after a rename", async () => {
    const renamed = repo(60, 40, "new-name");
    const { adapter, send } = fixture(Response.json({ id: 50, login: "member" }),
      page([repo(61)], apparentNext), page([renamed]), Response.json(renamed), page([{ name: "main" }]), Response.json(renamed));
    await expect(adapter.verifyRepositories(personal, pat(), [60], authority())).resolves.toEqual([
      { providerResourceId: "60", region: null, capability: "read" }
    ]);
    expect(send.mock.calls.map(([url]) => url.origin)).toEqual(Array(6).fill("https://api.github.com"));
    expect(send.mock.calls[2]![0].searchParams.get("page")).toBe("2");
    expect(route(send, 4)).toBe("/repos/checkout/new-name/branches");
  });

  it.each(["pending approval", "outside the token selection", "public read without explicit Contents"])(
    "keeps public metadata discoverable and withholds coverage (%s)", async () => {
      // All three provider-side states have the same observable public responses.
      const listing = { ...repo(60), visibility: "public", private: false };
      const identity = () => Response.json({ id: 50, login: "member" });
      const discovery = fixture(identity(), page([listing]));
      const metadata = await discovery.adapter.discoverRepositories(personal, pat(), 1, authority());
      expect(metadata.repositories[0]).toMatchObject({ id: 60, visibility: "public" });

      const { adapter, send } = fixture(identity(), page([listing]), Response.json(listing), page([]), Response.json(listing));
      await expect(adapter.verifyRepositories(personal, pat(), [60], authority())).rejects.toMatchObject({ code: "insufficient-permissions" });
      expect(send).toHaveBeenCalledTimes(2);
    }
  );

  it("requires Contents access even after authenticated private metadata access", async () => {
    const { adapter, send } = fixture(Response.json({ id: 50, login: "member" }), page([repo(60)]),
      Response.json(repo(60)), new Response(null, { status: 403 }));
    await expect(adapter.verifyRepositories(personal, pat(), [60], authority())).rejects.toMatchObject({ code: "insufficient-permissions" });
    expect(send).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["public before probe", { ...repo(60), visibility: "public" }, repo(60), "insufficient-permissions", 3],
    ["public after probe", repo(60), { ...repo(60), visibility: "public" }, "insufficient-permissions", 5],
    ["transfer after probe", repo(60), repo(60, 99), "repository-inaccessible", 5],
    ["missing visibility", repo(60), { ...repo(60), visibility: undefined }, "malformed-response", 5],
    ["inconsistent private flag", repo(60), { ...repo(60), private: false }, "malformed-response", 5]
  ] as const)("denies ambiguous or changing private repository evidence (%s)", async (_, before, after, code, count) => {
    const { adapter, send } = fixture(Response.json({ id: 50, login: "member" }), page([repo(60)]),
      Response.json(before), page([]), Response.json(after));
    await expect(adapter.verifyRepositories(personal, pat(), [60], authority())).rejects.toMatchObject({ code });
    expect(send).toHaveBeenCalledTimes(count);
  });

  it("withholds the whole selection if it includes an internal repository", async () => {
    const { adapter, send } = fixture(Response.json({ id: 50, login: "member" }),
      page([repo(60), { ...repo(61), visibility: "internal" }]));
    await expect(adapter.verifyRepositories(personal, pat(), [60, 61], authority())).rejects.toMatchObject({ code: "insufficient-permissions" });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("withholds verified targets after revocation at final disclosure", async () => {
    const { adapter, send } = fixture(Response.json({ id: 50, login: "member" }), page([repo(60)]),
      Response.json(repo(60)), page([]), Response.json(repo(60)));
    const access = { assertCurrent: async () => { if (send.mock.calls.length === 5) throw new Error("revoked"); } };
    await expect(adapter.verifyRepositories(personal, pat(), [60], access)).rejects.toMatchObject({ code: "authority-denied" });
    expect(send).toHaveBeenCalledTimes(5);
  });

  it("enforces the overall deadline across successful requests", async () => {
    const budget = new AbortController();
    const original = AbortSignal.timeout;
    const timer = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => ms === 30_000 ? budget.signal : original(ms));
    const { adapter, send } = fixture(Response.json({ id: 50, login: "member" }), page([repo(60)]));
    const access = { assertCurrent: async () => { if (send.mock.calls.length === 2) budget.abort(); } };
    try {
      await expect(adapter.verifyRepositories(personal, pat(), [60], access)).rejects.toMatchObject({ code: "timeout" });
      expect(send).toHaveBeenCalledTimes(2);
    } finally { timer.mockRestore(); }
  });

  it("denies a repository whose name now resolves to a different ID", async () => {
    const { adapter, send } = fixture(Response.json({ id: 50, login: "member" }), page([repo(60)]), Response.json(repo(90)));
    await expect(adapter.verifyRepositories(personal, pat(), [60], authority())).rejects.toMatchObject({ code: "repository-inaccessible" });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("does not use broad PAT visibility to verify an undiscovered ID", async () => {
    const { adapter, send } = fixture(Response.json({ id: 50, login: "member" }), page([repo(60, 99), repo(80)]));
    await expect(adapter.verifyRepositories(personal, pat(), [60], authority())).rejects.toMatchObject({ code: "repository-inaccessible" });
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("GitHub request boundary", () => {
  it("rechecks authority before every request, including a retry", async () => {
    const { adapter, send } = fixture(new Response(null, { status: 503 }));
    const access = authority();
    access.assertCurrent.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("private decision"));
    await expect(adapter.discoverRepositories(personal, pat(), 1, access)).rejects.toMatchObject({
      code: "authority-denied", message: "authority-denied"
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("denies initial requests and responds to cancellation during an authority check", async () => {
    const { adapter, send } = fixture();
    const cancelled = new AbortController();
    const access = { signal: cancelled.signal, assertCurrent: async () => { cancelled.abort(); } };
    await expect(adapter.discoverRepositories(personal, pat(), 1, access)).rejects.toMatchObject({ code: "cancelled" });
    await expect(adapter.discoverRepositories(personal, pat(), 1, {
      assertCurrent: async () => { throw new Error("denied"); }
    })).rejects.toMatchObject({ code: "authority-denied" });
    expect(send).not.toHaveBeenCalled();
  });

  it("denies repository metadata when authority changes during discovery", async () => {
    const { adapter, send } = fixture(Response.json({ id: 50, login: "member" }), page([repo(60)]));
    const access = { assertCurrent: vi.fn<import("./verification").GitHubVerificationAccess["assertCurrent"]>() };
    access.assertCurrent.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("revoked"));
    await expect(adapter.discoverRepositories(personal, pat(), 1, access)).rejects.toMatchObject({ code: "authority-denied" });
    expect(access.assertCurrent.mock.calls).toEqual(Array(3).fill([
      { operation: "discover-repositories", connection: personal, page: 1 }
    ]));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("propagates cancellation during a request", async () => {
    const abort = new AbortController();
    const adapter = new GitHubVerification(async () => {
      abort.abort(new Error("sensitive cancellation reason"));
      return new Promise<Response>(() => {});
    }, clock);
    await expect(adapter.discoverRepositories(personal, pat(), 1, {
      ...authority(), signal: abort.signal
    })).rejects.toMatchObject({ code: "cancelled", message: "cancelled" });
  });


  it("reports a per-request timeout without a retry or leaked cancellation reason", async () => {
    const requestDeadline = new AbortController();
    const realTimeout = AbortSignal.timeout;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms =>
      ms === 5_000 ? requestDeadline.signal : realTimeout(ms));
    const send = vi.fn<GitHubFetch>(async () => {
      requestDeadline.abort(new Error("private timeout details"));
      return new Promise<Response>(() => {});
    });
    try {
      const adapter = new GitHubVerification(send, clock);
      await expect(adapter.discoverRepositories(personal, pat(), 1, authority())).rejects.toMatchObject({
        code: "timeout", message: "timeout"
      });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
    }
  });

  it("rejects installation token expiry while rechecking authority before dispatch", async () => {
    let time = now;
    const { send } = fixture(Response.json(installation), tokenReply({ metadata: "read" }, now + 1));
    const adapter = new GitHubVerification(send, { now: () => new Date(time) });
    const access = authority();
    access.assertCurrent.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => { time += 1; });
    await expect(adapter.discoverRepositories(app, key, 1, access)).rejects.toMatchObject({ code: "invalid-credential" });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("honors rate limits and excludes provider messages from failures", async () => {
    const { adapter, send } = fixture(new Response(null, { status: 403, headers: { "retry-after": "90" } }));
    await expect(adapter.discoverRepositories(personal, pat(), 1, authority())).rejects.toMatchObject({
      code: "rate-limited", retryAt: now + 90_000
    });
    expect(send).toHaveBeenCalledTimes(1);

    const secondary = fixture(Response.json({ message: "secondary rate limit with private details" }, { status: 403 }));
    await expect(secondary.adapter.discoverRepositories(personal, pat(), 1, authority())).rejects.toMatchObject({
      code: "rate-limited", message: "rate-limited"
    });
  });

  it("bounds the response stream and rejects redirects, malformed data, and inaccessible credentials", async () => {
    const cases = [
      [Response.json({ login: "member" }), "malformed-response"],
      [new Response("x".repeat(2 * 1024 * 1024 + 1)), "response-limit"],
      [Response.redirect("https://elsewhere.invalid"), "malformed-response"],
      [new Response(null, { status: 401 }), "invalid-credential"]
    ] as const;
    for (const [response, code] of cases) {
      const { adapter, send } = fixture(response);
      await expect(adapter.discoverRepositories(personal, pat(), 1, authority())).rejects.toMatchObject({ code });
      expect(send).toHaveBeenCalledTimes(1);
    }
  });

  it("rejects control characters in repository refs before disclosure", async () => {
    const { adapter } = fixture(Response.json({ id: 50, login: "member" }),
      page([{ ...repo(60), default_branch: "main" + String.fromCharCode(31) }]));
    await expect(adapter.discoverRepositories(personal, pat(), 1, authority())).rejects.toMatchObject({
      code: "malformed-response"
    });
  });

  it("bounds pagination even when the upstream links to more results", async () => {
    const { adapter, send } = fixture(Response.json({ id: 50, login: "member" }), page([], apparentNext));
    await expect(adapter.discoverRepositories(personal, pat(), 20, authority())).rejects.toMatchObject({ code: "response-limit" });
    expect(send.mock.calls[1]![0].searchParams.get("page")).toBe("20");
  });
});