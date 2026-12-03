import { fork } from "node:child_process";
import { once } from "node:events";
import { expect } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import type { login } from "./iam-conformance";
import type { client } from "./knowledge-conformance";

export async function inProcess<T>(database: string,headers: Awaited<ReturnType<typeof login>>,work: (call: ReturnType<typeof client>) => Promise<T>,
  fixture: "knowledge-process" | "retrieval-process" = "knowledge-process",profile?: "embedding" | "chunking") {
  const child = fork(new URL("./"+fixture+".ts",import.meta.url),[database,...(profile ? [profile] : [])],{ execArgv: ["--import","tsx"],stdio: ["ignore","ignore","inherit","ipc"] });
  const exit = once(child,"exit");
  try {
    const address = await Promise.race([once(child,"message").then(([url]) => String(url)),exit.then(() => { throw new Error("Child failed to start"); })]);
    return await work(async (op,params = {},body,status = 200) => {
      const route = apiContract[op];
      const path = route.path.replace(/:(\w+)/gu,(_match,key: string) => encodeURIComponent(params[key]!));
      const response = await fetch(address+path,{ method: route.method,headers: { ...headers,...(body && { "content-type": "application/json" }) },
        ...(body && { body: JSON.stringify(body) }) });
      const json: unknown = await response.json();
      expect(response.status,op+" "+JSON.stringify(json)).toBe(status);
      return json;
    });
  } finally { if (child.connected) child.disconnect(); await exit; }
}
