import { rejectQaMode } from "./qa-environment";
import { createHash,X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { checkServerIdentity } from "node:tls";
import { createGitHubManagementEdge } from "@agentcontext/credential-worker/github-acceptance-edge";
import { githubDeploymentConfigurationHash,verifyGitHubDeployment } from "@agentcontext/credential-worker/github-deployment-manifest";
import { offlineGitHubPlan } from "@agentcontext/credential-worker/github-acceptance-plan";
import { z } from "zod";

const files = "/run/github-edge/";
const common = "/run/github-scope/";
const certificateDigest = (cert: Uint8Array) => createHash("sha256").update(cert).digest("hex");
const unavailable = () => new Error("GitHub HTTPS edge unavailable");
const readDocument = async (file: string): Promise<unknown> => JSON.parse(await readFile(file,"utf8")) as unknown;

const routes = z.object({
  ordinaryServerName: z.literal("ordinary"),
  protectedServerName: z.literal("protected"),
  ordinaryCertificateDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  protectedCertificateDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  clientCertificateDigest: z.string().regex(/^[a-f0-9]{64}$/u)
}).strict();

function pin(servername: string,accepted: string,ca: Buffer,client: { key: Buffer; cert: Buffer }) {
  return { ca,...client,servername,minVersion: "TLSv1.2" as const,checkServerIdentity(host: string,cert: Parameters<typeof checkServerIdentity>[1]) {
    return checkServerIdentity(host,cert) ?? (certificateDigest(cert.raw) === accepted ? undefined : unavailable());
  } };
}

async function main() {
  rejectQaMode(process.env);
  const { plan } = offlineGitHubPlan(await readDocument(common+"plan.json"));
  if (plan.version !== 2 || plan.candidate !== process.env.GITHUB_ACCEPTANCE_CANDIDATE_SHA) throw unavailable();
  const { manifest } = verifyGitHubDeployment(await readDocument(common+"manifest.json"),plan);
  if (!process.getuid || !process.getgid || process.getuid()+":"+process.getgid() !== manifest.edge.uid) throw unavailable();
  const route = routes.parse(await readDocument(files+"routes.json"));
  if (githubDeploymentConfigurationHash(route) !== manifest.edge.routeConfigurationDigest) throw unavailable();
  const [key,cert,clientKey,clientCert,ordinaryCa,protectedCa] = await Promise.all([
    readFile(files+"public.key"),readFile(files+"public.crt"),readFile(files+"upstream.key"),readFile(files+"upstream.crt"),
    readFile(files+"ordinary-ca.crt"),readFile(files+"protected-ca.crt")
  ]);
  if (certificateDigest(new X509Certificate(cert).raw) !== manifest.edge.tlsCertificateDigest ||
      certificateDigest(new X509Certificate(clientCert).raw) !== route.clientCertificateDigest) throw unavailable();
  const client = { key: clientKey,cert: clientCert };
  const server = createGitHubManagementEdge({ tls: { key,cert },origin: manifest.edge.origin,
    ordinaryOrigin: "https://ordinary:8443",protectedOrigin: "https://protected:8443",sessionOrigin: "https://protected:8444",
    ordinaryTls: pin(route.ordinaryServerName,route.ordinaryCertificateDigest,ordinaryCa,client),
    protectedTls: pin(route.protectedServerName,route.protectedCertificateDigest,protectedCa,client) });
  server.once("error",() => { console.error(unavailable().message); process.exitCode = 1; });
  const terminate = () => { server.close(); server.closeAllConnections(); };
  process.once("SIGTERM",terminate);
  process.once("SIGINT",terminate);
  server.listen(8443,"0.0.0.0");
}

void main().catch(() => { console.error(unavailable().message); process.exitCode = 1; });
