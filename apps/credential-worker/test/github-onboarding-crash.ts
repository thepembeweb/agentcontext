import { createHash, randomUUID } from "node:crypto";
import { MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { githubCallback, githubSetupVersion } from "@agentcontext/contracts/github-setup";
import { materialSchema } from "@agentcontext/credential-management";
import { z } from "zod";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { composeGitHubOnboarding } from "../src/github/onboarding";
import { credentialSessionProof } from "../src/session";
import { clock, identities, testProvider } from "./fixture";

// Disposable fixtures cross the child boundary through stdin. Diagnostics never include the input.
const base = z.object({ database: z.string(), proof: credentialSessionProof });
const input = z.discriminatedUnion("boundary",[
  base.extend({ boundary: z.literal("admitted"), version: githubSetupVersion, material: materialSchema }),
  base.extend({ boundary: z.literal("callback"), claim: githubCallback, signingKeySha256: z.string() })
]);
async function run() {
  const parts: Buffer[] = [];
  for await (const part of process.stdin) parts.push(Buffer.from(part));
  const request = input.parse(JSON.parse(Buffer.concat(parts).toString()));
  const { database } = request, { actor } = identities(database);
  const runtime = await MongoInfrastructure.open(testSettings(database), event => {
    if (request.boundary === "admitted" && event.operation === "github-pending-credential-manage" &&
      event.result === "committed") process.exit(73);
  });
  const env = { ...process.env, SECRET_MANAGEMENT_PROVIDER: testProvider, CREDENTIAL_PROVIDER_MODE: "local-test",
    CREDENTIAL_REGION: "us-east-1", CREDENTIAL_AWS_ACCOUNT: "123456789012", CREDENTIAL_NAMESPACE: "test",
    CREDENTIAL_RECEIPT_KEY: createHash("sha256").update("receipt/"+database).digest("hex") };
  const config = request.boundary === "callback" ? {
    connection: { authentication: "github-installation" as const, appId: 20,clientId: "Iv1.test",installationId: 30,accountId: 40 },
    ownerId: null, workspaceId: null, signingKeySha256: request.signingKeySha256
  } : { connection: { authentication: "github-fine-grained-token" as const,userId: 50,accountId: 40 },
    ownerId: actor.principalId,workspaceId: actor.workspaceId,signingKeySha256: null };
  try {
    const authenticate = await composeGitHubOnboarding(runtime,clock,{ next: () => randomUUID() },env,
      { ...config,organisationId: database,configurationId: "approved" },async () => { throw Error("unexpected key load"); },
      async url => {
        if (request.boundary === "callback" && url.pathname === "/app/installations/30") process.exit(73);
        throw Error("unexpected fixture request");
      });
    const api = await authenticate(request.proof);
    if (request.boundary === "callback") await api.acceptCallback(request.claim);
    else await api.submit(request.version,request.material);
  } finally { await runtime.close(); }
}
run().then(() => { process.exitCode = 3; },() => { process.exitCode = 2; });
