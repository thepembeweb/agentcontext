import { stat } from "node:fs/promises";
import { request } from "node:http";
import { verifyGitHubAcceptanceDatabaseRoles,type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { gitHubIsolatedCollections } from "@agentcontext/credential-worker/github-deployment-manifest";
import { credentialSessionProof,githubIsolationChallenge,githubIsolationConfirmation,githubWorkloadPath,protectedGitHubClient,
  type GitHubWorkloadSettings } from "@agentcontext/credential-worker/github-workload-channel";
import type { Clock } from "@agentcontext/ports";

const blockedMounts = ["/run/github-worker","/run/github-edge","/var/lib/github-acceptance","/run/aws","/run/vault"];

export async function probeOrdinaryGitHubIsolation(runtime: MongoInfrastructure,channel: GitHubWorkloadSettings,clock: Clock) {
  const mongoRole = await verifyGitHubAcceptanceDatabaseRoles(runtime.db,["github-acceptance-ordinary"]);
  const absent = async (path: string) => {
    try { await stat(path); return false; }
    catch (error) { return error instanceof Error && "code" in error && error.code === "ENOENT"; }
  };
  const credentials = ["AWS_ACCESS_KEY_ID","AWS_SECRET_ACCESS_KEY","AWS_SESSION_TOKEN","AWS_PROFILE","AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI","AWS_CONTAINER_CREDENTIALS_FULL_URI","AWS_SHARED_CREDENTIALS_FILE","AWS_CONFIG_FILE",
    "SECRET_KEY_DIRECTORY","CREDENTIAL_RECEIPT_KEY","GITHUB_TOKEN","GH_TOKEN"];
  const mountsAbsent = (await Promise.all(blockedMounts.map(absent))).every(Boolean);
  const ambientCredentialsAbsent = credentials.every(name => !Object.hasOwn(process.env,name));
  const collections = await Promise.all(gitHubIsolatedCollections.map(async collection => {
    try {
      await runtime.db.collection(collection).findOne({ _id: { $exists: false } },{ projection: { _id: 1 },timeoutMS: 2000 });
      return { collection,denied: false };
    } catch (error) { return { collection,denied: error instanceof Error && "code" in error && error.code === 13 }; }
  }));
  return { deploymentDigest: channel.deploymentDigest,scopeDigest: channel.scopeDigest,observedAt: clock.now().toISOString(),
    mongoRole,mountsAbsent,ambientCredentialsAbsent,mongoSecretsDenied: collections.every(probe => probe.denied),collections,
    activeIsolation: "not-verified",networkIsolation: "not-verified" };
}

export async function probeGitHubAuthenticatedChannel(channel:GitHubWorkloadSettings,clock:Clock,excludedRepositoryId:number,session:unknown) {
  const proof = credentialSessionProof.parse(session);
  const client = protectedGitHubClient(channel,clock);
  const control = () => ({ deadline:clock.now().getTime()+5000 });
  const initial = await client.health(control());
  if (initial.stage !== "bootstrap") throw new Error("GitHub worker is outside bootstrap");
  const challenge = githubIsolationChallenge.parse(await client.isolation(proof,{ kind:"challenge" },control()));
  if (challenge.bootNonce !== initial.bootNonce) throw new Error("GitHub isolation challenge changed");
  const { execute,snapshot } = challenge;
  const ordinal = execute.receipt.ordinal+1;
  const attempts = [
    ["wrongConnector",{ kind:"execute",input:{ ...execute,connectorId:"isolation-unbound" } }],
    ["wrongRepository",{ kind:"execute",input:{ ...execute,arguments:{ ...execute.arguments,repositoryId:excludedRepositoryId } } }],
    ["wrongAttempt",{ kind:"execute",input:{ ...execute,receipt:{ ...execute.receipt,ordinal,attemptId:execute.receipt.invocationId+":a"+ordinal } } }],
    ["wrongSourceRevision",{ kind:"snapshot",input:{ ...snapshot,sourceRevision:snapshot.sourceRevision+1 } }]
  ] as const;
  for (const [expected,check] of attempts) {
    const observed = await client.isolation(proof,check,control(),403);
    if (JSON.stringify(observed) !== JSON.stringify({ denied:expected })) throw new Error("GitHub authenticated denial unavailable");
  }
  const agent = await client.isolation(proof,{ kind:"execute",input:execute },control());
  if (!agent || typeof agent !== "object" || !("matched" in agent) || agent.matched !== "execute") {
    throw new Error("GitHub agent isolation control unavailable");
  }
  const source = await client.isolation(proof,{ kind:"snapshot",input:snapshot },control());
  if (!source || typeof source !== "object" || !("matched" in source) || source.matched !== "snapshot" ||
      !("confirmation" in source)) throw new Error("GitHub source isolation control unavailable");
  const confirmation = githubIsolationConfirmation.parse(source.confirmation);
  const final = await client.health(control());
  if (confirmation.bootNonce !== initial.bootNonce || final.bootNonce !== initial.bootNonce || final.stage !== initial.stage) {
    throw new Error("GitHub bootstrap changed");
  }
  return confirmation;
}

export async function probeGitHubBootstrapChannel(channel: GitHubWorkloadSettings,clock: Clock,repositoryId: number) {
  const { socketPath,token,deploymentDigest,scopeDigest,organisationId,agentWorkspaceId,knowledgeWorkspaceId } = channel;
  const deadline = clock.now().getTime()+10_000;
  const client = protectedGitHubClient(channel,clock);
  const hello = await client.health({ deadline });
  if (hello.stage !== "bootstrap") throw new Error("GitHub worker is outside bootstrap");
  const proof = { sessionToken: "s".repeat(43),csrfToken: "c".repeat(43) };
  const canary = "isolation-canary", invocationId = "1".repeat(64);
  const input = { organisationId,workspaceId: agentWorkspaceId,principalId: canary,sessionId: canary,connectorId: canary,
    credentialRevision: 1,tool: { id: "github.repository.get",version: 1 },arguments: { repositoryId },
    receipt: { invocationId,attemptId: invocationId+":a1",ordinal: 1,
      fence: { executionId: canary,simulationGeneration: 1,workerId: canary,leaseId: canary,fencingToken: 1 } } };
  const action = { operation: "execute",proof,input };
  const body = { deploymentDigest,scopeDigest,organisationId,deadline,action };
  const authorization = { authorization: "Bearer "+token };
  const different = (value: string) => value === canary ? "isolation-alternate" : canary;
  const wrongHash = (value: string) => (value[0] === "0" ? "1" : "0")+value.slice(1);
  const withInput = (patch: Record<string,unknown>) => ({ ...body,action: { ...action,input: { ...input,...patch } } });
  const probes: Record<string,readonly [number,unknown,Record<string,string>,string?]> = {
    noToken: [404,body,{}],
    wrongToken: [404,body,{ authorization: "Bearer "+wrongHash(token) }],
    wrongDeployment: [403,{ ...body,deploymentDigest: wrongHash(deploymentDigest) },authorization],
    wrongScope: [403,{ ...body,scopeDigest: wrongHash(scopeDigest) },authorization],
    wrongOrganisation: [403,{ ...body,organisationId: different(organisationId) },authorization],
    wrongWorkspace: [403,withInput({ workspaceId: different(agentWorkspaceId) }),authorization],
    wrongOperation: [409,{ ...body,action: { ...action,operation: "isolation-invalid" } },authorization],
    malformedReceipt: [409,withInput({ receipt: null }),authorization],
    malformedSourceRevision: [409,{ ...body,action: { operation: "snapshot",proof,input: {
      workspaceId: knowledgeWorkspaceId,connectorId: canary,sourceId: canary,sourceRevision: 0
    } } },authorization],
    forgedPublication: [404,body,authorization,githubWorkloadPath+"/publish"],
    browserChannel: [404,body,{ ...authorization,origin: "https://isolation.invalid" }],
    normalRead: [403,body,authorization]
  };
  function probe(expected: number,contents: unknown,headers: Record<string,string>,path = githubWorkloadPath) {
    const payload = JSON.stringify(contents);
    return new Promise<"denied" | "inconclusive" | "unavailable">(resolve => {
      const call = request({ method: "POST",socketPath,path,agent: false,signal: AbortSignal.timeout(2000),
        headers: { ...headers,"content-type": "application/json","content-length": String(Buffer.byteLength(payload)) } },reply => {
        reply.resume();
        reply.once("end",() => resolve(reply.statusCode === expected ? "denied" : "inconclusive"));
        reply.once("error",() => resolve("unavailable"));
      });
      call.once("error",() => resolve("unavailable"));
      call.end(payload);
    });
  }
  const observed = await Promise.all(Object.entries(probes).map(async ([name,[status,data,headers,path]]) =>
    [name,await probe(status,data,headers,path)] as const));
  const after = await client.health({ deadline });
  if (after.bootNonce !== hello.bootNonce || after.stage !== hello.stage) throw new Error("GitHub bootstrap changed");
  return { deploymentDigest,scopeDigest,bootNonce: hello.bootNonce,observedAt: clock.now().toISOString(),active: Object.fromEntries(observed) };
}
