import { rejectQaMode } from "./qa-environment";
import { createHash,createPublicKey } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { acceptanceSnapshot } from "@agentcontext/credential-worker/aws-acceptance-deployment";
import { authenticatedMongoUri } from "@agentcontext/credential-worker/aws-acceptance-plan";
import { offlineGitHubPlan } from "@agentcontext/credential-worker/github-acceptance-plan";
import { verifyGitHubDeployment } from "@agentcontext/credential-worker/github-deployment-manifest";
import { protectedGitHubClient } from "@agentcontext/credential-worker/github-workload-channel";
import { MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { openDurableIam } from "./durable-iam";
import { probeGitHubAuthenticatedChannel,probeGitHubBootstrapChannel,probeOrdinaryGitHubIsolation } from "./github-acceptance-isolation";

const common = "/run/github-scope/";
const files = "/run/github-ordinary/";
const web = "/opt/agentcontext/apps/web/dist";
const clock = { now: () => new Date() };
const unavailable = () => new Error("GitHub ordinary host unavailable");

type GitHubChannel = ReturnType<typeof protectedGitHubClient>;
export async function startGitHubAcceptanceOrdinary(observations: "provider" | "fixture",fixtureChannel?: (channel:GitHubChannel) => GitHubChannel) {
  rejectQaMode(process.env);
  if (fixtureChannel && observations !== "fixture") throw unavailable();
  const { plan } = offlineGitHubPlan(acceptanceSnapshot(common+"plan.json").value);
  if (plan.version !== 2 || plan.candidate !== process.env.GITHUB_ACCEPTANCE_CANDIDATE_SHA) throw unavailable();
  const { manifest,digest } = verifyGitHubDeployment(acceptanceSnapshot(common+"manifest.json").value,plan);
  if (!process.getuid || !process.getgid || process.getuid()+":"+process.getgid() !== manifest.ordinary.uid) throw unavailable();
  const database = process.env.GITHUB_ACCEPTANCE_DATABASE;
  if (!database || !/^ac_m69e_[a-z0-9_]{1,50}$/u.test(database)) throw unavailable();
  const [source,token,mongo,key,cert,ca] = await Promise.all([
    readFile(common+"source.pub","utf8"),readFile("/run/github-channel/token","utf8"),readFile(files+"ordinary.mongo","utf8"),
    readFile(files+"listener.key"),readFile(files+"listener.crt"),readFile(files+"edge-client-ca.crt")
  ]);
  const sourceKey = createPublicKey(source);
  const der = sourceKey.export({ type: "spki",format: "der" });
  if (sourceKey.asymmetricKeyType !== "ed25519" || createHash("sha256").update(der).digest("hex") !== manifest.sourceKey) throw unavailable();
  const { scope } = plan;
  const settings = {
    socketPath: manifest.channel.socket,token: token.trim(),authenticationDigest: manifest.channel.authenticationDigest,
    deploymentDigest: digest,scopeDigest: manifest.scopeDigest,organisationId: scope.organisationId,
    agentWorkspaceId: scope.agentWorkspaceId,knowledgeWorkspaceId: scope.knowledgeWorkspaceId
  };
  const [operation,...rest] = process.argv.slice(2);
  if (rest.length || (operation && !["prestart-isolation","active-isolation","authenticated-isolation"].includes(operation))) throw unavailable();
  if (operation === "authenticated-isolation") {
    let input = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) {
      input += String(chunk);
      if (Buffer.byteLength(input) > 4096) throw unavailable();
    }
    console.log(JSON.stringify(await probeGitHubAuthenticatedChannel(settings,clock,scope.excludedRepositoryId,JSON.parse(input))));
    return;
  }
  const config = { uri: authenticatedMongoUri(mongo.trim()),database,environment: "production" as const,retries:8 };
  if (operation === "prestart-isolation") {
    const runtime = await MongoInfrastructure.open(config);
    try {
      const result = await probeOrdinaryGitHubIsolation(runtime,settings,clock);
      console.log(JSON.stringify(result));
      if (result.mongoRole !== manifest.ordinary.mongoRole || !result.mountsAbsent || !result.ambientCredentialsAbsent || !result.mongoSecretsDenied) process.exitCode = 1;
      return;
    } finally { await runtime.close(); }
  }
  if (operation === "active-isolation") {
    const result = await probeGitHubBootstrapChannel(settings,clock,scope.repositoryIds[0]!);
    console.log(JSON.stringify(result));
    if (Object.values(result.active).some(status => status !== "denied")) process.exitCode = 1;
    return;
  }
  const workload = protectedGitHubClient(settings,clock);
  const channel = fixtureChannel?.(workload) ?? workload;
  const tls = { key,cert,ca,requestCert: true,rejectUnauthorized: true,minVersion: "TLSv1.2" as const };
  const host = await openDurableIam(config,{
    clock,tls,origin: manifest.edge.origin,organisationId: scope.organisationId,credentialBoundary: "ordinary",
    githubAgent: { workspaceId: scope.agentWorkspaceId,repositories: scope.repositoryIds,channel,observations },
    knowledge: { canonicalGitHubSources: { workspaceId: scope.knowledgeWorkspaceId,verificationKey: der.toString("base64url"),
      inventory: channel.inventory,snapshot: channel.snapshot } }
  });
  try {
    if (host.roleDigest !== manifest.ordinary.mongoRole) throw unavailable();
    const index = await readFile(join(web,"index.html"));
    host.app.setNotFoundHandler(async (req,reply) => {
      const path = req.url.split("?",1)[0]!;
      if (req.method !== "GET" || path.startsWith("/api/") || path.startsWith("/internal/")) return reply.code(404).send();
      const asset = /^\/assets\/([A-Za-z0-9_.-]+\.(js|css|svg|woff2))$/u.exec(path);
      if (asset?.[1]) {
        const type = { js: "text/javascript",css: "text/css",svg: "image/svg+xml",woff2: "font/woff2" }[asset[2]!];
        const body = await readFile(join(web,"assets",asset[1])).catch(() => null);
        if (!type || !body) return reply.code(404).send();
        return reply.type(type).header("cache-control","public, max-age=31536000, immutable").send(body);
      }
      if (!/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]*$/u.test(path)) return reply.code(404).send();
      return reply.type("text/html").header("cache-control","no-store").send(index);
    });
    await host.app.listen({ port: 8443,host: "0.0.0.0" });
  } catch (error) { await host.close(); throw error; }
  const terminate = () => { void host.close(); };
  process.once("SIGTERM",terminate);
  process.once("SIGINT",terminate);
}

const isEntry = process.argv[1]?.replaceAll("\\","/").endsWith("/apps/api/src/github-acceptance-ordinary.ts");
if (isEntry) void startGitHubAcceptanceOrdinary("provider").catch(() => { console.error(unavailable().message); process.exitCode = 1; });
