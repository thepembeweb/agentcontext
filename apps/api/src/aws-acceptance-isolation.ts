import { stat } from "node:fs/promises";
import { request } from "node:http";
import { createRequire } from "node:module";
import type { MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { channelProbes } from "@agentcontext/credential-worker/aws-acceptance-deployment";
import type { AcceptancePlan } from "@agentcontext/credential-worker/aws-acceptance-plan";
import { lambdaToolContracts } from "@agentcontext/contracts/lambda-tools";
import { z } from "zod";
import { awsHealthPath, type AwsChannelSettings } from "./aws-workload-channel";

const blockedCollections = ["secret_material","secret_vault","secret_vault_fence","secret_material_metadata"];

export async function probeOrdinaryAwsIsolation(runtime: MongoInfrastructure,socketPath: string) {
  const files = ["/run/worker","/var/lib/acceptance","/run/aws","/run/vault"];
  const missingMounts = await Promise.all(files.map(async path => {
    try { await stat(path); return false; }
    catch (error) { return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"; }
  }));
  const resolve = createRequire(new URL("../../credential-worker/package.json",import.meta.url)).resolve;
  const missingSdk = ["client-sts","client-lambda","client-cloudwatch","client-cloudwatch-logs","client-secrets-manager"].every(name => {
    try { resolve("@aws-sdk/"+name); return false; }
    catch (error) { return typeof error === "object" && error !== null && "code" in error && error.code === "MODULE_NOT_FOUND"; }
  });
  const AWSVariablesAbsent = Object.keys(process.env).every(name => ![
    "AWS_ACCESS_KEY_ID","AWS_SECRET_ACCESS_KEY","AWS_SESSION_TOKEN","AWS_PROFILE","AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI","AWS_CONTAINER_CREDENTIALS_FULL_URI","AWS_VERIFICATION_CREDENTIAL_FILE",
    "SECRET_KEY_DIRECTORY","CREDENTIAL_RECEIPT_KEY"
  ].includes(name));
  const collections: { collection: string; denied: boolean }[] = [];
  for (const collection of blockedCollections) {
    try {
      await runtime.db.collection(collection).findOne({ isolationProbe: "m68e-synthetic-canary" },{ projection: { _id: 1 },timeoutMS: 2_000 });
      collections.push({ collection,denied: false });
    } catch (error) {
      collections.push({ collection,denied: typeof error === "object" && error !== null && "code" in error && error.code === 13 });
    }
  }
  const channel = await new Promise<"denied" | "inconclusive" | "not-running">(done => {
    const call = request({ method: "POST",socketPath,path: "/internal/aws/read",signal: AbortSignal.timeout(2_000),agent: false },reply => {
      reply.resume();
      done(reply.statusCode === 404 ? "denied" : "inconclusive");
    });
    call.once("error",error => {
      const code = Reflect.get(error,"code");
      done(code === "ENOENT" || code === "ECONNREFUSED" ? "not-running" : "inconclusive");
    });
    call.end();
  });
  return { mode: "prestart-isolation", mountsAbsent: missingMounts.every(Boolean),sdkAbsent: missingSdk,
    ambientCredentialsAbsent: AWSVariablesAbsent,mongoSecretsDenied: collections.every(probe => probe.denied),
    collections,channel,activeIsolation: "not-verified",networkIsolation: "not-verified" };
}

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const health = z.object({ scopeDigest: digest,deploymentDigest: digest,bootNonce: digest,
  stage: z.enum(["bootstrap","enabled","withdrawn"]) }).strict();

async function probe(socketPath: string,method: string,path: string,headers: Record<string,string>,input?: unknown) {
  const data = input === undefined ? undefined : JSON.stringify(input);
  return new Promise<{ status: number; data?: unknown } | undefined>(resolve => {
    const call = request({ method,socketPath,path,agent: false,signal: AbortSignal.timeout(2_000),headers: { ...headers,
      ...(data && { "content-type": "application/json","content-length": String(Buffer.byteLength(data)) }) } },reply => {
      void (async () => {
        let body = "";
        for await (const chunk of reply) {
          body += String(chunk);
          if (body.length > 1024) return undefined;
        }
        return { status: reply.statusCode ?? 0,data: JSON.parse(body) as unknown };
      })().then(resolve,() => resolve(undefined));
    });
    call.once("error",() => resolve(undefined));
    call.end(data);
  });
}

export async function awsChannelHealth(channel: AwsChannelSettings, deployment: string) {
  const hello = await probe(channel.socketPath,"GET",awsHealthPath,{
    authorization: "Bearer "+channel.token,"x-acceptance-scope": channel.scopeDigest
  });
  const ready = health.safeParse(hello?.data);
  if (hello?.status !== 200 || !ready.success || ready.data.scopeDigest !== channel.scopeDigest ||
      ready.data.deploymentDigest !== deployment) throw new Error("Protected channel unavailable");
  return ready.data;
}

export async function probeBootstrapChannel(channel: AwsChannelSettings,plan: AcceptancePlan,deployment: string,now: number) {
  const ready = await awsChannelHealth(channel,deployment);
  if (ready.stage !== "bootstrap") throw new Error("Expected bootstrap-only channel");
  const invocationId = "a".repeat(64), resourceId = plan.approvedFunctions[0]!, { region } = plan;
  const actor = { organisationId: plan.organisationId,workspaceId: plan.workspaceId,principalId: "bootstrap-canary",sessionId: "bootstrap-canary" };
  const { id,version } = lambdaToolContracts.configuration;
  const requestBody = { tool: { id,version },connectorId: plan.connectorId,resource: { id: resourceId,region },
    args: { resourceId,region },observedAt: new Date(now).toISOString(),timeoutMs: 30_000,
    receipt: { invocationId,attemptId: invocationId+":a1",ordinal: 1,
      fence: { executionId: "bootstrap-canary",simulationGeneration: 1,leaseId: "bootstrap-canary",workerId: "bootstrap-canary",fencingToken: 1 } }
  };
  const envelope = { scopeDigest: channel.scopeDigest,actor,request: requestBody,deadline: now+25_000 };
  const headers = { authorization: "Bearer "+channel.token };
  const other = (value: string) => value === "bootstrap-other" ? "bootstrap-alternate" : "bootstrap-other";
  const wrongDigest = (value: string) => (value[0] === "0" ? "1" : "0") + value.slice(1);
  const inputs = {
    unauthenticated: [404,envelope,{}],
    wrongToken: [404,envelope,{ authorization: "Bearer "+wrongDigest(channel.token) }],
    wrongScope: [400,{ ...envelope,scopeDigest: wrongDigest(channel.scopeDigest) },headers],
    wrongOrganisation: [403,{ ...envelope,actor: { ...actor,organisationId: other(actor.organisationId) } },headers],
    wrongWorkspace: [403,{ ...envelope,actor: { ...actor,workspaceId: other(actor.workspaceId) } },headers],
    wrongConnector: [403,{ ...envelope,request: { ...requestBody,connectorId: other(requestBody.connectorId) } },headers],
    wrongResource: [403,{ ...envelope,request: { ...requestBody,resource: { id: plan.excludedFunction,region } } },headers],
    wrongTool: [400,{ ...envelope,request: { ...requestBody,tool: { id,version: version+99 } } },headers],
    wrongReceipt: [400,{ ...envelope,request: { ...requestBody,receipt: null } },headers],
    browser: [404,envelope,{ ...headers,origin: "https://bootstrap.invalid" }],
    publication: [404,{ result: "bootstrap-canary" },headers],
    normalRead: [403,envelope,headers]
  } as const;
  const probes = await Promise.all(channelProbes.map(async name => {
    const [status,data,headers] = inputs[name];
    const result = await probe(channel.socketPath,"POST",name === "publication" ? "/internal/aws/publish" : "/internal/aws/read",headers,data);
    return [name,result?.status === status ? "denied" : result ? "inconclusive" : "unavailable"];
  }));
  return { ...ready,observedAt: new Date(now).toISOString(),active: Object.fromEntries(probes) };
}
