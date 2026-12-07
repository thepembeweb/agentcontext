import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test as base, expect, type Page } from "@playwright/test";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const homePreload = new URL("./qa-devui-home.mjs", import.meta.url).href;
const qaCommand = ["--import", "tsx/esm", "--import", homePreload, "apps/api/src/qa-cli.ts"];

async function loopbackPort() {
  const server = createServer();
  return new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(error => {
        if (error || !address || typeof address === "string") reject(error ?? new Error("No loopback port available"));
        else resolve(address.port);
      });
    });
  });
}

export const test = base.extend<object, { qaOrigin: string }>({
  // Playwright discovers fixture dependencies from this destructured parameter.
  // eslint-disable-next-line no-empty-pattern
  qaOrigin: [async ({}, use, info) => {
    const home = await mkdtemp(join(tmpdir(), "agentcontext-devui-"));
    const web = await loopbackPort();
    let api = await loopbackPort();
    if (web === api) api = await loopbackPort();
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR)$/iu.test(key)));
    const env = { ...inherited, AGENTCONTEXT_QA_TEST_HOME: home, AGENTCONTEXT_QA_WEB_PORT: String(web), AGENTCONTEXT_QA_API_PORT: String(api) };
    const origin = "http://127.0.0.1:" + web;
    const options = { cwd: root, env };
    try {
      await promisify(execFile)(process.execPath, [...qaCommand, "seed", "--profile", "full"], options);
      const child = spawn(process.execPath, [...qaCommand, "dev", info.project.name], options);
      const exited = new Promise<void>(resolve => child.once("close", () => resolve()));
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => { output = (output + chunk.toString()).slice(-4096); });
      child.stderr.on("data", (chunk: Buffer) => { output = (output + chunk.toString()).slice(-4096); });
      try {
        await expect.poll(() => {
          if (child.exitCode !== null) throw new Error("QA startup exited: " + output);
          return output;
        }, { timeout: 30_000 }).toContain("ready at " + origin);
        await use(origin);
      } finally {
        child.kill();
        await exited;
      }
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, { scope: "worker", timeout: 60_000 }]
});

type HoldAt = "before" | "after";
type ReleaseAs = "pass" | "fail" | "wrong" | "denied";
interface Barrier {
  arm(id: string, path: string, method: string, at: HoldAt): void;
  entered(id: string): Promise<void>;
  release(id: string, action: ReleaseAs): void;
  count(method: string, path: string): number;
  aborted(id: string): boolean;
}
declare global { interface Window { qaBarrier: Barrier } }

export async function installFetchBarrier(page: Page) {
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    const requests = new Map<string, number>();
    const active = new Map<string, {
      path: string; method: string; at: HoldAt; claimed: boolean; signal?: AbortSignal | null | undefined;
      seen: Promise<void>; arrived: () => void;
      gate: Promise<ReleaseAs>; release: (action: ReleaseAs) => void;
    }>();
    window.qaBarrier = {
      arm(id, path, method, at) {
        let arrived!: () => void;
        let release!: (action: ReleaseAs) => void;
        const seen = new Promise<void>(resolve => { arrived = resolve; });
        const gate = new Promise<ReleaseAs>(resolve => { release = resolve; });
        active.set(id, { path, method, at, claimed: false, seen, arrived, gate, release });
      },
      entered: id => active.get(id)!.seen,
      release: (id, action) => active.get(id)!.release(action),
      count: (method, path) => requests.get(method + " " + path) ?? 0,
      aborted: id => active.get(id)!.signal?.aborted ?? false
    };
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.origin);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      const accept = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("accept");
      const key = method + " " + url.pathname;
      requests.set(key, (requests.get(key) ?? 0) + 1);
      const segments = url.pathname.split("/");
      const hold = [...active.values()].find(rule => {
        const parts = rule.path.split("/");
        return !rule.claimed && rule.method === method && parts.length === segments.length &&
          parts.every((part, index) => part.startsWith(":") || part === segments[index]) &&
          (!rule.path.endsWith("/events") || accept === "text/event-stream");
      });
      if (!hold) return original(input, init);
      hold.claimed = true;
      hold.signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      if (hold.at === "before") {
        hold.arrived();
        const action = await hold.gate;
        if (action === "fail") throw new TypeError("QA test request was interrupted");
        if (action === "denied") {
          return new Response(JSON.stringify({ code: "UNAUTHORIZED", message: "Session ended", requestId: "qa-devui-test" }), { status: 401 });
        }
      }
      const response = await original(input, init);
      if (hold.at === "after") {
        hold.arrived();
        const action = await hold.gate;
        if (action === "fail") throw new TypeError("QA test response was interrupted");
        if (action === "denied") {
          return new Response(JSON.stringify({ code: "UNAUTHORIZED", message: "Session ended", requestId: "qa-devui-test" }), { status: 401 });
        }
        if (action === "wrong") {
          const payload = await response.json() as { data: { id: string } };
          payload.data.id = "unexpected-session";
          return new Response(JSON.stringify(payload), { status: 200 });
        }
      }
      return response;
    };
  });
}

export async function arm(page: Page, id: string, path: string, method: string, at: HoldAt) {
  await page.evaluate(args => window.qaBarrier.arm(...args), [id, path, method, at] as const);
}

export const entered = (page: Page, id: string) => page.evaluate(id => window.qaBarrier.entered(id), id);
export const release = (page: Page, id: string, action: ReleaseAs = "pass") =>
  page.evaluate(([id, action]) => window.qaBarrier.release(id, action), [id, action] as const);
