import { randomUUID } from "node:crypto";
import { chmod, open, readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { MongoExecutionStore, MongoInfrastructure, PersistenceError, verifyFoundation } from "@agentcontext/adapters-mongodb";
import { composeControlledAwsReads, observeRevocation, revocationRequest, type ScopedRevocationObservation } from "@agentcontext/credential-worker/aws-controlled-worker";
import { acceptancePlan, authenticatedMongoUri, planDigest, readAcceptanceFile, validateLiveApproval } from "@agentcontext/credential-worker/aws-acceptance-plan";
import { investigationSeed } from "@agentcontext/demo-runtime/agent-composition";
import { awsToolCheck } from "./durable-aws";
import { executionAuthority } from "./durable-execution";
import { protectedAwsServer } from "./aws-workload-channel";

const clock = { now: () => new Date() };
const ids = { next: (kind: string) => kind + "-" + randomUUID() };

async function main(env: NodeJS.ProcessEnv) {
  const { AWS_ACCEPTANCE_PLAN_FILE, AWS_ACCEPTANCE_APPROVAL_FILE, AWS_ACCEPTANCE_CHANNEL_FILE,
    AWS_ACCEPTANCE_BUDGET_FILE, AWS_ACCEPTANCE_SOCKET, AWS_ACCEPTANCE_REVOCATION_FILE, MONGODB_URI } = env;
  if (!AWS_ACCEPTANCE_PLAN_FILE || !AWS_ACCEPTANCE_APPROVAL_FILE || !AWS_ACCEPTANCE_CHANNEL_FILE ||
      !AWS_ACCEPTANCE_BUDGET_FILE || !/^\/var\/lib\/acceptance\/[a-z0-9][a-z0-9-]{0,63}\.claim$/u.test(AWS_ACCEPTANCE_BUDGET_FILE) || !AWS_ACCEPTANCE_SOCKET ||
      !MONGODB_URI || env.AWS_ACCEPTANCE_MODE !== "controlled-live") throw new Error();
  const plan = acceptancePlan.parse(await readAcceptanceFile(AWS_ACCEPTANCE_PLAN_FILE));
  const approval = await readAcceptanceFile(AWS_ACCEPTANCE_APPROVAL_FILE);
  const grant = validateLiveApproval(approval,plan,"read-only",clock.now().getTime());
  if (AWS_ACCEPTANCE_REVOCATION_FILE && !isAbsolute(AWS_ACCEPTANCE_REVOCATION_FILE)) throw new Error();
  const scopeDigest = planDigest(plan);
  const shutdown = new AbortController();
  let captured = false;
  const capture = (session: ScopedRevocationObservation) => {
    if (!AWS_ACCEPTANCE_REVOCATION_FILE || captured) return;
    captured = true;
    const capturedAt = clock.now().getTime();
    console.log(JSON.stringify({ event: "aws-revocation-baseline",scopeDigest,resource: session.expectedFunction,
      capturedAt,expiresAt: session.expiresAt }));
    void (async () => {
      while (!shutdown.signal.aborted && clock.now().getTime() < grant.expiresAt) {
        let raw: unknown;
        try { raw = await readAcceptanceFile(AWS_ACCEPTANCE_REVOCATION_FILE); }
        catch (error) {
          if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
          await sleep(plan.observationIntervalSeconds*1000,undefined,{ signal: shutdown.signal });
          continue;
        }
        const request = revocationRequest.parse(raw);
        if (request.scopeDigest !== scopeDigest || Date.parse(request.actionAt) < capturedAt) throw new Error();
        const category = request.mechanism === "trust-withdrawal" ? "trust-change" :
          request.mechanism === "session-revocation" ? "session-revocation" : "read-only";
        const observation = validateLiveApproval(approval,plan,category,clock.now().getTime());
        const evidence = await observeRevocation(request,session,clock,Math.min(observation.expiresAt,grant.expiresAt),
          plan.maximumObservationAttempts,plan.observationIntervalSeconds*1000,shutdown.signal);
        console.log(JSON.stringify({ event: "aws-upstream-revocation",scopeDigest,requests,...evidence }));
        return;
      }
    })().catch(() => {
      console.log(JSON.stringify({ event: "aws-upstream-revocation",scopeDigest,status: "inconclusive" }));
    });
  };
  const token = (await readFile(AWS_ACCEPTANCE_CHANNEL_FILE,"utf8")).trim();
  if (!/^[a-f0-9]{64}$/u.test(token) || env.AWS_ACCEPTANCE_CANDIDATE_SHA !== plan.candidateSha) throw new Error();
  // An approval can start only one request budget. The operator retains this ledger across container restarts.
  const claim = await open(AWS_ACCEPTANCE_BUDGET_FILE,"wx",0o600);
  await claim.close();
  let requests = 0;
  const reserve = () => {
    if (clock.now().getTime() >= grant.expiresAt || requests >= plan.maximumProviderRequests) throw new PersistenceError("unavailable");
    requests++;
  };
  const runtime = await MongoInfrastructure.open({ uri: authenticatedMongoUri(MONGODB_URI),database: plan.database,environment: "production" });
  try {
    await verifyFoundation(runtime.db);
    const worker = await composeControlledAwsReads(runtime,plan,grant.enrollmentDigest,clock,ids,env,reserve,observation => {
      console.log(JSON.stringify({ event: "aws-protected-observation",scopeDigest,requests,...observation }));
    },AWS_ACCEPTANCE_REVOCATION_FILE ? { functionArn: plan.approvedFunctions[0]!,capture } : undefined);
    const version = investigationSeed().versions.find(row => row.id === "agent-lambda-investigator-v2");
    if (!version) throw new Error();
    const { providerId,modelId } = version.modelConfiguration;
    const authority = executionAuthority({ ids,clock,providerId,modelId,ceilings: version.executionLimits,
      aws: { checkDisclosure: worker.currentToolDisclosure.bind(worker) } });
    const check = awsToolCheck(false);
    const server = protectedAwsServer({ socketPath: AWS_ACCEPTANCE_SOCKET,scopeDigest,token },clock,async (actor,request,deadline,signal) => {
      const now = clock.now().getTime();
      if (now >= grant.expiresAt || deadline > grant.expiresAt || actor.organisationId !== plan.organisationId ||
          actor.workspaceId !== plan.workspaceId || request.connectorId !== plan.connectorId ||
          [request.resource,...request.resource.members ?? []].some(resource =>
            resource.region !== plan.region || !plan.approvedFunctions.includes(resource.id))) throw new PersistenceError("not_found");
      const { fence } = request.receipt;
      const store = new MongoExecutionStore(runtime,actor,fence.simulationGeneration,authority,clock,ids,signal);
      const effects = worker.toolEffects(store,fence,check);
      const value = await effects.readProtected!(request,signal);
      return effects.protectedProjection(request.receipt,value,{ signal,remainingMS: () => deadline - clock.now().getTime() });
    });
    process.umask(0o007);
    await new Promise<void>((resolve,reject) => { server.once("error",reject); server.listen(AWS_ACCEPTANCE_SOCKET,resolve); });
    if (process.platform !== "win32") await chmod(AWS_ACCEPTANCE_SOCKET,0o660);
    console.log(JSON.stringify({ event: "aws-controlled-worker-ready",scopeDigest,candidate: plan.candidateSha }));
    await new Promise<void>(done => {
      const stop = () => { shutdown.abort(); server.closeAllConnections(); server.close(() => done()); };
      process.once("SIGTERM",stop);
      process.once("SIGINT",stop);
      setTimeout(stop,Math.max(0,grant.expiresAt - clock.now().getTime())).unref();
    });
  } finally { await runtime.close(); }
}

void main(process.env).catch(() => { console.error("Controlled AWS worker unavailable"); process.exitCode = 1; });
