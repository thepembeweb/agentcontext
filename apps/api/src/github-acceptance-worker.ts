import { rejectQaMode } from "./qa-environment";
import { createPrivateKey,createPublicKey,randomBytes,randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { MongoInfrastructure,PersistenceError,verifyFoundation,verifyGitHubAcceptanceDatabaseRoles,type ExecutionAuthority } from "@agentcontext/adapters-mongodb";
import { githubRepositoryInvestigationSchema } from "@agentcontext/contracts/github-reads";
import { acceptanceSnapshot } from "@agentcontext/credential-worker/aws-acceptance-deployment";
import { authenticatedMongoUri } from "@agentcontext/credential-worker/aws-acceptance-plan";
import { verifyGitHubPrestartObservation } from "@agentcontext/credential-worker/github-deployment-manifest";
import { approvedGitHubProviderSession,createGitHubAcceptanceWorker,offlineGitHubPlan,openGitHubAcceptanceRuntime,
  githubActivationMatchesApproval,githubDeploymentConfigurationHash,retainGitHubObservations,verifyGitHubDeployment,
  verifyGitHubProviderConfiguration,verifySelectedGitHubProvider,
  type ControlledGitHubWorkload,type GitHubDeploymentPlan } from "@agentcontext/credential-worker/github-acceptance-entry";
import { compositionSeed } from "@agentcontext/demo-runtime/agent-composition";
import { executionAuthority } from "./durable-execution";
import { openDurableIam } from "./durable-iam";
import { pinGitHubAuthorityFile,prepareGitHubSocket } from "./github-acceptance-authority";

const clock = { now: () => new Date() };
const ids = { next: (kind: string) => kind+"-"+randomUUID() };
const denied = () => new PersistenceError("not_found");
const shared = "/run/github-scope/";
const files = "/run/github-worker/";

function readProofFile(path: string) {
  try { return acceptanceSnapshot(path); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

function protectedExecution(plan: GitHubDeploymentPlan): ExecutionAuthority {
  const template = compositionSeed.versions[0];
  if (!template) throw denied();
  const { providerId,modelId } = template.modelConfiguration;
  return { check(tx,actor,record,operation,disclosing) {
    const snapshot = record.compositionSnapshot;
    const binding = snapshot.connectorBindings[0];
    const output = snapshot.modelConfiguration.outputSchema;
    if (!binding || snapshot.connectorBindings.length !== 1 || record.trigger || actor.organisationId !== plan.scope.organisationId ||
      actor.workspaceId !== plan.scope.agentWorkspaceId || snapshot.graph.id !== "graph-investigator" || snapshot.graph.version !== 1 ||
      output?.id !== githubRepositoryInvestigationSchema.id || output.version !== githubRepositoryInvestigationSchema.version ||
      !binding.resourceIds.length || binding.resourceIds.some(id => !plan.scope.repositoryIds.some(approved => String(approved) === id))) throw denied();
    return executionAuthority({ providerId,modelId,clock,ids,ceilings: template.executionLimits,
      github: { connectorId: binding.connectorId } }).check(tx,actor,record,operation,disclosing);
  } };
}

export async function startGitHubAcceptanceWorker(env: NodeJS.ProcessEnv,send: Parameters<typeof createGitHubAcceptanceWorker>[0]["send"],
  hostMode: Parameters<typeof openGitHubAcceptanceRuntime>[0]["hostMode"] = "linux-filtered") {
  rejectQaMode(env);
  if (env.GITHUB_ACCEPTANCE_MODE !== "controlled" || env.CREDENTIAL_PROVIDER_MODE !== "live") throw denied();
  const scope = acceptanceSnapshot(shared+"plan.json");
  const { plan } = offlineGitHubPlan(scope.value);
  if (plan.version !== 2 || plan.candidate !== env.GITHUB_ACCEPTANCE_CANDIDATE_SHA) throw denied();
  const deployment = acceptanceSnapshot(shared+"manifest.json");
  const { manifest,digest } = verifyGitHubDeployment(deployment.value,plan);
  if (!process.getuid || !process.getgid || process.getuid()+":"+process.getgid() !== manifest.protectedWorker.uid) throw denied();
  const prestart = acceptanceSnapshot(shared+"prestart.json");
  verifyGitHubPrestartObservation(prestart.value,manifest,digest,clock.now());

  const providerFile = acceptanceSnapshot(files+"provider.json");
  const configuration = verifyGitHubProviderConfiguration(providerFile.value,manifest,env);
  const enrollment = acceptanceSnapshot(files+"enrollment.json");
  const operatorKey = pinGitHubAuthorityFile(shared+"operator.pub"), isolationKey = pinGitHubAuthorityFile(shared+"isolation.pub");
  const sourcePublicKey = pinGitHubAuthorityFile(shared+"source.pub");
  const appKey = pinGitHubAuthorityFile(files+"app.key");
  const channel = pinGitHubAuthorityFile("/run/github-channel/token"), receipt = pinGitHubAuthorityFile(files+"receipt.key");
  const sourceKey = pinGitHubAuthorityFile(files+"source.key"), evidenceKey = pinGitHubAuthorityFile(files+"evidence.key");
  const key = pinGitHubAuthorityFile(files+"listener.key"), cert = pinGitHubAuthorityFile(files+"listener.crt");
  const edgeClientCa = pinGitHubAuthorityFile(files+"edge-client-ca.crt");
  const mongoFiles = ["management.mongo","action.mongo","authentication.mongo"].map(name => pinGitHubAuthorityFile(files+name));
  const pins = [operatorKey,isolationKey,sourcePublicKey,appKey,channel,receipt,sourceKey,evidenceKey,key,cert,edgeClientCa,...mongoFiles];
  if (configuration.type === "aws-secrets-manager") pins.push(pinGitHubAuthorityFile(files+"aws-workload.json"));
  const verifier = createPublicKey(operatorKey.value);
  const reviewer = createPublicKey(isolationKey.value);
  await prepareGitHubSocket(manifest.channel.socket);
  const bootstrapApproval = acceptanceSnapshot(files+"bootstrap-approval.json");
  const shutdown = new AbortController();
  const gate = await openGitHubAcceptanceRuntime({ plan,verifier,reviewer,prestart,bootstrapApproval,clock,hostMode,
    nonce: () => randomBytes(32).toString("hex"),manifest: { value: deployment.value,
      current: () => !shutdown.signal.aborted && deployment.current() && scope.current() && providerFile.current() &&
        enrollment.current() && pins.every(pin => pin.current()) } });

  const uris = mongoFiles.map(file => file.value.toString("utf8"));
  const [managementIdentity,actionIdentity,authenticationIdentity] = uris.map(uri => ({
    uri: authenticatedMongoUri(uri.trim()),database: configuration.database,environment: "production" as const
  }));
  if (!managementIdentity || !actionIdentity || !authenticationIdentity || new Set(uris.map(uri => uri.trim())).size !== 3) throw denied();
  const management = await MongoInfrastructure.open(managementIdentity);
  try {
    // Checkpoint writes and protected disclosure fence the same durable IAM records.
    // The extra bounded transaction retries apply to database work only.
    const actions = await MongoInfrastructure.open({ ...actionIdentity,retries:8 });
    try {
      await verifyFoundation(management.db);
      await verifyFoundation(actions.db);
      const vault = configuration.type === "mongodb";
      const managementRole = await verifyGitHubAcceptanceDatabaseRoles(management.db,[
        "github-acceptance-management",...(vault ? ["github-acceptance-vault-admission"] : [])
      ]);
      const actionRole = await verifyGitHubAcceptanceDatabaseRoles(actions.db,[
        "github-acceptance-action",...(vault ? ["github-acceptance-vault-reader"] : [])
      ]);
      const channelToken = channel.value.toString("utf8"), receiptKey = receipt.value.toString("utf8");
      const workerEnv = { ...env,CREDENTIAL_RECEIPT_KEY: receiptKey.trim() };
      let providerTransport: ControlledGitHubWorkload["storageTransport"];
      const explicit: ControlledGitHubWorkload["storageTransport"] = configuration.type === "aws-secrets-manager" ? {
        session: async () => {
          if (!providerTransport || typeof providerTransport.session !== "function") throw denied();
          return providerTransport.session();
        },
        reserve(operation) {
          if (!providerTransport) throw denied();
          return providerTransport.reserve(operation);
        }
      } : undefined;
      const tls = { key:key.value,cert:cert.value,ca:edgeClientCa.value,requestCert: true,rejectUnauthorized: true };
      const retained = plan.allocations.some(allocation => allocation.phase === "upstream-observation") ?
        retainGitHubObservations(clock,Date.parse(plan.deadline),original =>
          console.log(JSON.stringify({ event: "github-observation-baseline",deploymentDigest: digest,original }))) : undefined;
      const servers = await createGitHubAcceptanceWorker({
        gate,plan,enrollment: enrollment.value,management,actions,clock,ids,env: workerEnv,
        tls,
        channelToken: channelToken.trim(),sourceSigningKey: createPrivateKey(sourceKey.value),evidenceSigningKey: createPrivateKey(evidenceKey.value),
        executionAuthority: protectedExecution(plan),readApprovedAppKey: async () => appKey.value.toString("utf8"),
        send,...(explicit && { storageTransport: explicit }),...(retained && { observation: retained })
      });
      const authentication = await openDurableIam(authenticationIdentity,{ clock,ids,tls,
        origin: manifest.edge.origin,organisationId: plan.scope.organisationId,credentialBoundary: "session-issuer" });
      if (githubDeploymentConfigurationHash([managementRole,actionRole,authentication.roleDigest]) !== manifest.protectedWorker.mongoRole) {
        await authentication.close();
        throw denied();
      }
      const terminate = () => shutdown.abort();
      process.once("SIGTERM",terminate);
      process.once("SIGINT",terminate);
      try {
        process.umask(0o007);
        servers.channel.listen(manifest.channel.socket);
        await once(servers.channel,"listening");
        await chmod(manifest.channel.socket,0o660);
        servers.management.listen(8443,"0.0.0.0");
        await once(servers.management,"listening");
        await authentication.app.listen({ port: 8444,host: "0.0.0.0" });
        console.log(JSON.stringify({ event: "github-protected-bootstrap",deploymentDigest: digest,bootstrap: gate.bootstrap }));
        let verified = false;
        const processed = new Set<string>();
        while (!shutdown.signal.aborted && clock.now().getTime() < Date.parse(plan.deadline)) {
          gate.livePhase();
          const providerApproval = readProofFile(files+"provider-approval.json");
          if (!verified && providerApproval) {
            const result = await gate.verifySelectedProvider(providerApproval,async reserve => {
              let canaryTransport: ControlledGitHubWorkload["storageTransport"];
              if (configuration.type === "aws-secrets-manager") {
                const makeTransport = await approvedGitHubProviderSession(configuration,files+"aws-workload.json",clock,reserve);
                canaryTransport = makeTransport(reserve);
                const confirmation = await verifySelectedGitHubProvider({
                  database: actions,plan,configuration,env: workerEnv,clock,transport: canaryTransport
                });
                providerTransport = makeTransport(gate.reserveSelectedProvider);
                return confirmation;
              }
              return verifySelectedGitHubProvider({ database: actions,plan,configuration,env: workerEnv,clock });
            });
            verified = true;
            console.log(JSON.stringify({ event: "github-selected-provider-confirmed",deploymentDigest: digest,...result }));
          }
          const phase = readProofFile(files+"phase-approval.json"), evidence = readProofFile(files+"activation.json");
          // The mounted files are published independently. Only matching inputs can claim a phase.
          if (verified && phase && evidence && githubActivationMatchesApproval(phase.value,evidence.value)) {
            const phaseDigest = githubDeploymentConfigurationHash(phase.value);
            if (!processed.has(phaseDigest)) {
              const enabled = await gate.activate(phase,evidence,servers.isolationConfirmation()?.digest);
              processed.add(phaseDigest);
              console.log(JSON.stringify({ event: "github-acceptance-phase",phase: enabled,deploymentDigest: digest }));
            }
          }
          const observationApproval = retained && readProofFile(files+"observation-approval.json");
          const observation = observationApproval && readProofFile(files+"observation.json");
          if (verified && retained && observationApproval && observation) {
            const identity = githubDeploymentConfigurationHash(observationApproval.value);
            if (!processed.has(identity)) {
              const result = await gate.observe(observationApproval,observation,(original,authority) =>
                retained.observe(original,{ send,...authority,signal: shutdown.signal }));
              processed.add(identity);
              console.log(JSON.stringify({ event: "github-upstream-observation",deploymentDigest: digest,...result }));
            }
          }
          await sleep(500,undefined,{ signal: shutdown.signal });
        }
      } catch (error) {
        if (!shutdown.signal.aborted) throw error;
      } finally {
        shutdown.abort();
        gate.close();
        retained?.clear();
        process.removeListener("SIGTERM",terminate);
        process.removeListener("SIGINT",terminate);
        for (const server of [servers.channel,servers.management]) server.closeAllConnections();
        await Promise.all([authentication.close(),
          ...[servers.channel,servers.management].map(server => new Promise<void>(resolve => server.close(() => resolve())))]);
      }
    } finally { await actions.close(); }
  } finally { await management.close(); }
}

const isEntry = process.argv[1]?.replaceAll("\\","/").endsWith("/apps/api/src/github-acceptance-worker.ts");
if (isEntry) void startGitHubAcceptanceWorker(process.env,(url,options) => fetch(url,options)).catch(() => {
  console.error("Controlled GitHub worker unavailable");
  process.exitCode = 1;
});
