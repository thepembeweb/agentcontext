import { rejectQaMode } from "./qa-environment";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { awsProjectionSigner, awsProjectionTrust, MongoExecutionStore, MongoInfrastructure,
  PersistenceError, verifyFoundation } from "@agentcontext/adapters-mongodb";
import { authorizeRevocation, composeControlledAwsReads, controlledProviderCanary, observeRevocation, scopedRevocationRequest,
  type ScopedRevocationObservation } from "@agentcontext/credential-worker/aws-controlled-worker";
import { claimAcceptanceBudget, sealProviderCanary, verifyProviderCanary } from "@agentcontext/credential-worker/aws-acceptance-budget";
import { acceptanceSnapshot, activationEvidence, checkActivation, checkDeployment,
  deploymentDigest } from "@agentcontext/credential-worker/aws-acceptance-deployment";
import { acceptancePlan, authenticatedMongoUri, planDigest, readAcceptanceFile, validateLiveApproval,
  validateScopedApproval } from "@agentcontext/credential-worker/aws-acceptance-plan";
import { investigationSeed } from "@agentcontext/demo-runtime/agent-composition";
import { awsToolCheck } from "./durable-aws";
import { executionAuthority } from "./durable-execution";
import { protectedAwsServer } from "./aws-workload-channel";
import type { Attribution } from "@agentcontext/adapters-mongodb";
import type { ProtectedReadRequest } from "@agentcontext/ports/execution";

const clock = { now: () => new Date() };
const ids = { next: (kind: string) => kind + "-" + randomUUID() };
const unavailable = () => new PersistenceError("not_found");
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";

async function main(env: NodeJS.ProcessEnv,args: string[]) {
  rejectQaMode(env);
  const { AWS_ACCEPTANCE_PLAN_FILE: scopeFile,AWS_ACCEPTANCE_APPROVAL_FILE: approvalFile,
    AWS_ACCEPTANCE_MANIFEST_FILE: manifestFile,AWS_ACCEPTANCE_CHANNEL_FILE: channelFile,
    AWS_ACCEPTANCE_BOOTSTRAP_RUN_ID: bootstrapRun,AWS_ACCEPTANCE_RUN_ID: runtimeRun,
    AWS_ACCEPTANCE_SOCKET: socketPath,AWS_ACCEPTANCE_REVOCATION_RUN_ID: observationRun,
    MONGODB_URI } = env;
  if (!scopeFile || !approvalFile || !manifestFile || !channelFile || !bootstrapRun || !runtimeRun ||
      !socketPath || !MONGODB_URI || env.AWS_ACCEPTANCE_MODE !== "controlled-live") throw unavailable();
  const plan = acceptancePlan.parse(await readAcceptanceFile(scopeFile));
  const manifestFileSnapshot = acceptanceSnapshot(manifestFile),bootstrapApproval = acceptanceSnapshot(approvalFile);
  const token = (await readFile(channelFile,"utf8")).trim();
  if (!/^[a-f0-9]{64}$/u.test(token) || env.AWS_ACCEPTANCE_CANDIDATE_SHA !== plan.candidateSha) throw unavailable();
  const scopeDigest = planDigest(plan);
  if (args.length) {
    if (args.length !== 2 || args[0] !== "verify-provider" || !args[1]) throw unavailable();
    const grant = validateScopedApproval(bootstrapApproval.value,plan,"provider","read-only",args[1],clock.now().getTime());
    const manifest = checkDeployment(manifestFileSnapshot.value,plan,grant,token);
    const current = () => bootstrapApproval.current() && manifestFileSnapshot.current() && clock.now().getTime() < grant.expiresAt;
    const budget = await claimAcceptanceBudget(grant,clock,current);
    const runtime = await MongoInfrastructure.open({ uri: authenticatedMongoUri(MONGODB_URI),database: plan.database,environment: "production" });
    try {
      await verifyFoundation(runtime.db);
      await controlledProviderCanary(runtime,plan,clock,env,scopeDigest,() => budget.reserve());
      if (!current()) throw unavailable();
      await sealProviderCanary(grant,scopeDigest);
      console.log(JSON.stringify({ event: "aws-selected-provider-verified",scopeDigest,deploymentDigest: deploymentDigest(manifest),
        provider: manifest.provider,approvalId: grant.approvalId,runId: grant.runId,observedAt: clock.now().toISOString(),requests: budget.requests }));
    } finally { await runtime.close(); }
    return;
  }
  const bootstrap = validateScopedApproval(bootstrapApproval.value,plan,"bootstrap","deployment",bootstrapRun,clock.now().getTime());
  const manifest = checkDeployment(manifestFileSnapshot.value,plan,bootstrap,token);
  const deployment = deploymentDigest(manifest);
  await claimAcceptanceBudget(bootstrap,clock,() => manifestFileSnapshot.current() && bootstrapApproval.current());
  const bootNonce = randomBytes(32).toString("hex");
  const shutdown = new AbortController();
  const physicalBudget = new AsyncLocalStorage<() => void>();
  let enabled: Awaited<ReturnType<typeof activate>> | undefined;
  let runtime: MongoInfrastructure | undefined;
  const inScope = (actor: Attribution,request: ProtectedReadRequest) =>
    actor.organisationId === plan.organisationId && actor.workspaceId === plan.workspaceId && request.connectorId === plan.connectorId &&
    [request.resource,...request.resource.members ?? []].every(resource => resource.region === plan.region &&
      plan.approvedFunctions.includes(resource.id));

  async function activate(evidenceFile: ReturnType<typeof acceptanceSnapshot>) {
    const approval = acceptanceSnapshot(approvalFile!);
    const grant = validateLiveApproval(approval.value,plan,"runtime","read-only",runtimeRun!,clock.now().getTime());
    if (grant.allocationDigest !== bootstrap.allocationDigest) throw unavailable();
    const evidence = activationEvidence.parse(evidenceFile.value);
    const provider = validateScopedApproval(approval.value,plan,"provider","read-only",evidence.selectedProvider.runId,
      Date.parse(evidence.selectedProvider.observedAt));
    const expiresAt = checkActivation(evidence,manifest,grant,bootNonce,bootStartedAt,provider,clock.now().getTime());
    await verifyProviderCanary(provider);
    const current = () => !shutdown.signal.aborted && clock.now().getTime() < expiresAt &&
      evidenceFile.current() && approval.current() && manifestFileSnapshot.current();
    const budget = await claimAcceptanceBudget(grant,clock,current);
    const trust = awsProjectionTrust({ deploymentDigest: deployment,scopeDigest },
      await readFile("/run/plan/projection.pub","utf8"),manifest.projectionKey);
    const sign = awsProjectionSigner(trust,await readFile("/run/worker/projection.key","utf8"));
    const reserve = () => {
      try {
        if (!current()) throw unavailable();
        const scoped = physicalBudget.getStore();
        if (scoped) scoped();
        else budget.reserve();
      } catch { throw unavailable(); }
    };
    let retained = false;
    const capture = (session: ScopedRevocationObservation) => {
      if (retained || !observationRun) return;
      retained = true;
      const capturedAt = clock.now().getTime();
      console.log(JSON.stringify({ event: "aws-revocation-baseline",scopeDigest,resource: session.expectedFunction,
        baselineAttemptId: session.baselineAttemptId,sessionDigest: session.sessionDigest,capturedAt,expiresAt: session.expiresAt }));
      void (async () => {
        while (current() && clock.now().getTime() < session.expiresAt) {
          let observation: ReturnType<typeof acceptanceSnapshot>;
          try { observation = acceptanceSnapshot("/run/worker/revocation.json"); }
          catch (error) {
            if (!missing(error)) throw error;
            await sleep(plan.observationIntervalSeconds * 1000,undefined,{ signal: shutdown.signal });
            continue;
          }
          const request = scopedRevocationRequest.parse(observation.value);
          const category = request.mechanism === "trust-withdrawal" ? "trust-change" :
            request.mechanism === "session-revocation" ? "session-revocation" : "read-only";
          const authorization = validateLiveApproval(approval.value,plan,"revocation",category,observationRun,clock.now().getTime());
          const limits = authorizeRevocation(request,authorization,session,capturedAt,clock.now().getTime());
          const observationBudget = await claimAcceptanceBudget(authorization,clock,() => current() && observation.current());
          const evidence = await physicalBudget.run(() => observationBudget.reserve(),() => observeRevocation(request,session,clock,
            Math.min(authorization.expiresAt,expiresAt),limits.maximumAttempts,limits.intervalSeconds * 1000,shutdown.signal));
          console.log(JSON.stringify({ event: "aws-upstream-revocation",scopeDigest,observationId: request.observationId,
            baselineAttemptId: request.baselineAttemptId,sessionDigest: request.sessionDigest,
            actionEvidenceDigest: request.actionEvidenceDigest,requests: observationBudget.requests,...evidence }));
          return;
        }
      })().catch(() => console.log(JSON.stringify({ event: "aws-upstream-revocation",scopeDigest,status: "inconclusive" })));
    };

    runtime = await MongoInfrastructure.open({ uri: authenticatedMongoUri(MONGODB_URI!),database: plan.database,environment: "production" });
    await verifyFoundation(runtime.db);
    const worker = await composeControlledAwsReads(runtime,plan,grant.enrollmentDigest,clock,ids,env,reserve,observation => {
      console.log(JSON.stringify({ event: "aws-protected-observation",scopeDigest,requests: budget.requests,...observation }));
    },observationRun ? { functionArn: plan.approvedFunctions[0]!,capture } : undefined,trust);
    const version = investigationSeed().versions.find(row => row.id === "agent-lambda-investigator-v2");
    if (!version) throw unavailable();
    const { providerId,modelId } = version.modelConfiguration;
    const check = awsToolCheck(false);
    const authority = executionAuthority({ ids,clock,providerId,modelId,ceilings: version.executionLimits,
      aws: { checkGraphDisclosure: true,checkDisclosure: (...args) => worker.currentToolDisclosure(...args,{
        check,invocationLimit: version.executionLimits.maxToolInvocations
      }) } });
    return { current, async dispatch(actor: Attribution,request: ProtectedReadRequest,deadline: number,signal: AbortSignal) {
      if (!current() || deadline > expiresAt) throw unavailable();
      const { fence } = request.receipt;
      const store = new MongoExecutionStore(runtime!,actor,fence.simulationGeneration,authority,clock,ids,signal);
      const effects = worker.toolEffects(store,fence,check);
      const value = await effects.readProtected!(request,signal);
      if (!current()) throw unavailable();
      const result = await effects.protectedProjection(request.receipt,value,{ signal,remainingMS: () => deadline-clock.now().getTime() },sign);
      if (!current()) throw unavailable();
      return result;
    } };
  }

  const server = protectedAwsServer({ socketPath,scopeDigest,token },clock,async (...args) => {
    if (!enabled?.current()) throw unavailable();
    return enabled.dispatch(...args);
  },{ inScope,health: () => ({ deploymentDigest: deployment,bootNonce,
    stage: enabled ? enabled.current() ? "enabled" : "withdrawn" : "bootstrap" }) });
  process.umask(0o007);
  const bootStartedAt = clock.now().getTime();
  await new Promise<void>((resolve,reject) => { server.once("error",reject); server.listen(socketPath,resolve); });
  try {
    if (process.platform !== "win32") await chmod(socketPath,0o660);
    console.log(JSON.stringify({ event: "aws-controlled-worker-bootstrap",scopeDigest,deploymentDigest: deployment,bootStartedAt }));
    const stop = () => shutdown.abort();
    process.once("SIGTERM",stop);
    process.once("SIGINT",stop);
    try {
      while (!shutdown.signal.aborted && clock.now().getTime() < bootstrap.expiresAt && manifestFileSnapshot.current()) {
        let evidence: ReturnType<typeof acceptanceSnapshot>;
        try { evidence = acceptanceSnapshot("/run/worker/activation.json"); }
        catch (error) {
          if (!missing(error)) throw error;
          await sleep(500,undefined,{ signal: shutdown.signal });
          continue;
        }
        enabled = await activate(evidence);
        console.log(JSON.stringify({ event: "aws-controlled-worker-enabled",scopeDigest,deploymentDigest: deployment }));
        break;
      }
      while (enabled?.current()) await sleep(500,undefined,{ signal: shutdown.signal });
    } catch (error) {
      if (!shutdown.signal.aborted) throw error;
    } finally {
      process.removeListener("SIGTERM",stop);
      process.removeListener("SIGINT",stop);
    }
  } finally {
    shutdown.abort();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await runtime?.close();
  }
}

void main(process.env,process.argv.slice(2)).catch(() => { console.error("Controlled AWS worker unavailable"); process.exitCode = 1; });
