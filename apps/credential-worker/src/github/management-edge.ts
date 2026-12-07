import { request as plainRequest,type IncomingHttpHeaders,type ServerResponse } from "node:http";
import { createServer,request as tlsRequest,type ServerOptions } from "node:https";
import type { ConnectionOptions } from "node:tls";
import { apiContract,githubManagementContract,githubProtectedBodyLimit } from "@agentcontext/contracts";
import { githubManagementOperation,githubSetupCallbackPath } from "./management-routes";

const management = githubManagementContract.listGitHubSetups.path;
const sessionPaths = [apiContract.login,apiContract.logout,apiContract.currentUser,apiContract.changePassword];
const internal = "/internal/github";
const hopByHop = new Set(["connection","keep-alive","proxy-authenticate","proxy-authorization","te","trailer","transfer-encoding","upgrade"]);
const inNamespace = (path: string, base: string) => path.toLowerCase() === base || path.toLowerCase().startsWith(base+"/");

function classify(method: string | undefined,target: string,origin: string) {
  if (!target.startsWith("/") || target.startsWith("//") || /[\\#]/u.test(target)) return "reject";
  for (const character of target) {
    const code = character.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) return "reject";
  }
  const raw = target.split("?",1)[0]!;
  const canonical = new URL(target,origin).pathname;
  const decoded = decodeURIComponent(canonical);
  const normalized = new URL(decoded.replaceAll("\\","/").replace(/\/{2,}/gu,"/"),origin).pathname;
  const forms = [raw,canonical,decoded,normalized];
  if (forms.some(path => inNamespace(path,internal))) return "reject";
  if (forms.some(path => sessionPaths.some(route => path.toLowerCase() === route.path.toLowerCase()))) {
    return forms.every(path => path === raw) && sessionPaths.some(route => route.method === method && route.path === raw)
      ? "session" : "reject";
  }
  if (![raw,canonical,decoded,normalized].some(path => inNamespace(path,management) || inNamespace(path,githubSetupCallbackPath))) {
    return "ordinary";
  }
  if (raw !== canonical || raw !== decoded || raw !== normalized) return "reject";
  return ((method === "GET" && raw === githubSetupCallbackPath) ||
    githubManagementOperation(method,raw)) ? "protected" : "reject";
}

function upstream(value: string,protocol: "http:" | "https:") {
  const url = new URL(value);
  if (url.protocol !== protocol || url.origin !== value || url.username || url.password) throw new Error("Invalid GitHub edge origin");
  return url;
}

function end(reply: ServerResponse,status: number) {
  if (!reply.headersSent) reply.writeHead(status,{ "cache-control": "no-store",connection: "close" });
  reply.end();
}

function forwardHeaders(headers: IncomingHttpHeaders) {
  const excluded = new Set(headers.connection?.toLowerCase().split(",").map(name => name.trim()));
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !hopByHop.has(name) && !excluded.has(name) &&
    !name.startsWith("x-forwarded-") && name !== "forwarded"));
}

type UpstreamTls = Pick<ConnectionOptions,"ca" | "cert" | "key" | "servername" | "pskCallback" | "ciphers" | "minVersion" | "maxVersion" | "checkServerIdentity">;

/** This trusted TLS ingress can read decrypted request bytes. Never attach request body or URL logging here. */
export function createGitHubManagementEdge(input: {
  tls: ServerOptions;
  origin: string;
  ordinaryOrigin: string;
  protectedOrigin: string;
  ordinaryTls?: UpstreamTls;
  protectedTls: UpstreamTls;
  sessionOrigin?: string;
}) {
  const origin = upstream(input.origin,"https:");
  const ordinary = upstream(input.ordinaryOrigin,input.ordinaryTls ? "https:" : "http:");
  const protectedListener = upstream(input.protectedOrigin,"https:");
  const sessionListener = input.sessionOrigin && upstream(input.sessionOrigin,"https:");
  return createServer({ ...input.tls,minVersion: "TLSv1.2",requestTimeout: 30_000,headersTimeout: 5_000,maxHeaderSize: 8192 },
    (request,reply) => {
      if (request.headers.host !== origin.host || !request.url || !request.method) return end(reply,404);
      let route: ReturnType<typeof classify>;
      try { route = classify(request.method,request.url,origin.origin); }
      catch { return end(reply,400); }
      if (route === "reject") return end(reply,404);
      if (route === "protected" && Number(request.headers["content-length"]) > githubProtectedBodyLimit) return end(reply,413);
      const headers = { ...forwardHeaders(request.headers),host: origin.host,"x-forwarded-proto": "https",
        "x-forwarded-host": origin.host };
      const target = route === "protected" ? protectedListener : route === "session" ? sessionListener : ordinary;
      if (!target) return end(reply,404);
      const tls = route === "ordinary" ? input.ordinaryTls : input.protectedTls;
      const send = tls ? tlsRequest : plainRequest;
      const options = { ...tls,method: request.method,
        path: request.url,headers,agent: false as const };
      const outbound = send(target,options,upstreamReply => {
        reply.writeHead(upstreamReply.statusCode ?? 502,forwardHeaders(upstreamReply.headers));
        upstreamReply.once("error",() => reply.destroy());
        upstreamReply.pipe(reply);
      });
      const foregroundRun = route === "ordinary" && request.method === apiContract.startAgentRun.method &&
        /^\/api\/v1\/workspaces\/[A-Za-z0-9_.-]+\/agent-executions$/u.test(new URL(request.url,origin.origin).pathname);
      outbound.setTimeout(foregroundRun ? 65_000 : 30_000,() => outbound.destroy());
      outbound.once("error",() => end(reply,502));
      reply.once("close",() => outbound.destroy());
      request.once("error",() => outbound.destroy());
      request.pipe(outbound);
    });
}
