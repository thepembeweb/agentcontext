import { createHash,createPublicKey,type KeyObject } from "node:crypto";
import type { ServerOptions } from "node:https";
import { IamState,PersistenceError,type ExecutionAuthority,type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import type { GitHubManagementCommand } from "@agentcontext/contracts";
import type { Clock,IdGenerator } from "@agentcontext/ports";
import { z } from "zod";
import type { GitHubDeploymentPlan } from "./acceptance-plan";
import { githubDeploymentConfigurationHash } from "./acceptance-deployment";
import type { GitHubAcceptancePhase,GitHubAcceptanceRuntime } from "./acceptance-runtime";
import { githubManagementContext } from "./management";
import { createGitHubManagementHttps } from "./management-https";
import { composeGitHubCredentialWorkload,githubWorkloadEnrollment,type ControlledGitHubWorkload } from "./onboarding";
import { githubInventoryRequest,githubSnapshotRequest } from "./source-access";
import { githubDisclosureRequest,githubReadCatalogue,type GitHubReadId } from "@agentcontext/contracts/github-reads";
import { githubToolReadRequest } from "./action";
import { githubRetrievalRequest } from "./tool-access";
import { GitHubFailure,type GitHubFetch } from "./transport";
import { protectedGitHubServer } from "./workload-channel";
import { githubAuthorityDenied,githubBootstrapIsolation,verifyGitHubCanonicalAdmission } from "./acceptance-isolation";
import type { OriginalGitHubObservation,retainGitHubObservations } from "./acceptance-observation";

export const gitHubAcceptanceEnrollment = z.object({
  managed: githubWorkloadEnrollment,
  slug: z.string().regex(/^[a-z\d-]{1,100}$/u),
  independent: z.array(githubWorkloadEnrollment).min(1).max(2)
}).strict();

function keyHash(key: KeyObject) {
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519") throw new Error("GitHub signing key is unavailable");
  return createHash("sha256").update(createPublicKey(key).export({ type: "spki",format: "der" })).digest("hex");
}

const deny = (): never => { throw new GitHubFailure("authority-denied"); };
const agentPhases = ["agent-execution","restart-recovery"] as const;
const knowledgePhases = ["knowledge-ingestion","restart-recovery"] as const;
type ManagementOperation = GitHubManagementCommand["operation"] | "inspect" | "create" | "submit-pat";

function managementPhases(workspaceId: string | undefined,operation: ManagementOperation): readonly GitHubAcceptancePhase[] {
  const managed = workspaceId === undefined;
  const onboarding = managed ? "managed-app" : "independent-pat";
  const replacement = managed ? "managed-replacement" : "pat-replacement";
  switch (operation) {
    case "inspect": return [onboarding,replacement,"local-withdrawal",...agentPhases,...knowledgePhases];
    case "prepare-replacement": return [replacement];
    case "create": return [onboarding];
    case "revoke":
    case "cleanup":
    case "release":
    case "restrict":
    case "abandon":
    case "retire": return [onboarding,replacement,"local-withdrawal"];
    default: return [onboarding,replacement];
  }
}

/** Wire only pinned, current campaign authority to the protected listeners. The caller owns both database clients. */
export async function createGitHubAcceptanceWorker(input: {
  gate: GitHubAcceptanceRuntime;
  plan: GitHubDeploymentPlan;
  enrollment: unknown;
  management: MongoInfrastructure;
  actions: MongoInfrastructure;
  clock: Clock;
  ids: IdGenerator;
  env: NodeJS.ProcessEnv;
  tls: ServerOptions;
  channelToken: string;
  sourceSigningKey: KeyObject;
  evidenceSigningKey: KeyObject;
  readApprovedAppKey(): Promise<string>;
  send: GitHubFetch;
  executionAuthority: ExecutionAuthority;
  storageTransport?: NonNullable<ControlledGitHubWorkload["storageTransport"]>;
  observation?: ReturnType<typeof retainGitHubObservations>;
}) {
  const { gate,plan,clock,ids,env } = input;
  const { manifest } = gate, { scope } = plan;
  const enrollment = gitHubAcceptanceEnrollment.parse(input.enrollment);
  const { managed,independent,slug } = enrollment;
  const workspaces = [...new Set([scope.agentWorkspaceId,scope.knowledgeWorkspaceId])];
  if (githubDeploymentConfigurationHash(enrollment) !== manifest.appConfigurationDigest ||
      keyHash(input.sourceSigningKey) !== manifest.sourceKey || keyHash(input.evidenceSigningKey) !== manifest.evidenceKey ||
      env.SECRET_MANAGEMENT_PROVIDER !== manifest.provider ||
      input.management.db.databaseName !== input.actions.db.databaseName ||
      managed.organisationId !== scope.organisationId || managed.connection.authentication !== "github-installation" ||
      managed.connection.accountId !== scope.accountId || managed.connection.appId !== scope.appId ||
      managed.connection.installationId !== scope.installationId || managed.signingKeySha256 !== scope.appKeyFingerprint ||
      new Set(independent.map(entry => entry.workspaceId)).size !== independent.length ||
      independent.some(entry => entry.workspaceId === null || !workspaces.includes(entry.workspaceId) ||
        entry.organisationId !== scope.organisationId || entry.connection.authentication !== "github-fine-grained-token" ||
        entry.connection.accountId !== scope.accountId || entry.connection.userId !== scope.patUserId)) deny();

  const controlled: ControlledGitHubWorkload = {
    workspaceIds: workspaces,repositoryIds: [...scope.repositoryIds],
    assertCurrent: gate.assertCurrent,reserveGitHub: gate.reserveGitHub,
    sourceSigningKey: input.sourceSigningKey,evidenceSigningKey: input.evidenceSigningKey,
    ...(input.storageTransport && { storageTransport: input.storageTransport }),
    ...(input.observation && { observation: input.observation })
  };
  const registry = await Promise.all([managed,...independent].map(async entry => {
    const args = [clock,ids,env,entry,input.readApprovedAppKey,input.send] as const;
    const [workload,actions] = await Promise.all([
      composeGitHubCredentialWorkload(input.management,...args,undefined,undefined,controlled),
      composeGitHubCredentialWorkload(input.actions,...args,input.executionAuthority,undefined,controlled)
    ]);
    return { entry,workload,actions };
  }));
  const management = githubManagementContext(registry.map(({ entry,workload }) =>
    entry.workspaceId === null ? { workload,app: { slug } } : { workspaceId: entry.workspaceId,workload }),clock,{
    run: (workspaceId,operation,work) => gate.run(managementPhases(workspaceId,operation),work)
  });

  async function forConnector(workspaceId: string,connectorId: string) {
    const owner = await input.actions.transaction("github-protected-connector",async tx => {
      const state = new IamState(tx,scope.organisationId);
      const row = await state.one("github_connector_setups",{ id: connectorId });
      if (!row) throw new PersistenceError("not_found");
      return { workspace: row.data.ownership.type === "workspace" ? row.data.ownership.workspaceId : null,
        owner: row.data.ownership.type === "workspace" ? row.data.createdBy : null,configurationId: row.configurationId };
    });
    const match = registry.find(({ entry }) => entry.workspaceId === owner.workspace && entry.ownerId === owner.owner &&
      entry.configurationId === owner.configurationId);
    if (!match || (owner.workspace !== null && owner.workspace !== workspaceId) || !match.actions.tools || !match.actions.sources) return deny();
    return { tools: match.actions.tools,sources: match.actions.sources };
  }

  async function disclosureConnector(inputValue: z.output<typeof githubDisclosureRequest>) {
    const { workspaceId,executionId,simulationGeneration } = inputValue;
    return input.actions.transaction("github-protected-disclosure-binding",async tx => {
      const record = await new IamState(tx,scope.organisationId).one("exec_records",{ workspaceId,executionId,simulationGeneration });
      const bindings = record?.value.compositionSnapshot.connectorBindings;
      if (bindings?.length !== 1 || !bindings[0]) return deny();
      return bindings[0].connectorId;
    });
  }

  async function executionFor(request:z.output<typeof githubToolReadRequest>) {
    const { repositoryId } = githubReadCatalogue[request.tool.id as GitHubReadId].args.parse(request.arguments);
    if (!scope.repositoryIds.includes(repositoryId)) return deny();
    return (await forConnector(request.workspaceId,request.connectorId)).tools;
  }

  const isolation = githubBootstrapIsolation(input.actions,clock,scope,gate.deploymentDigest,gate.bootstrap.nonce);
  const channel = protectedGitHubServer({
    socketPath: manifest.channel.socket,token: input.channelToken,authenticationDigest: manifest.channel.authenticationDigest,
    deploymentDigest: gate.deploymentDigest,scopeDigest: manifest.scopeDigest,organisationId: scope.organisationId,
    agentWorkspaceId: scope.agentWorkspaceId,knowledgeWorkspaceId: scope.knowledgeWorkspaceId
  },clock,{
    health: gate.health,isolate:isolation.check,
    authorityDenied: githubAuthorityDenied,
    current: operation => {
      const phase = gate.livePhase();
      if (!phase) return false;
      const phases: readonly GitHubAcceptancePhase[] = operation.operation === "snapshot" ||
        operation.operation === "inventory" && operation.input.workspaceId === scope.knowledgeWorkspaceId ? knowledgePhases : agentPhases;
      return phases.includes(phase);
    },
    tools: {
      execute: (proof,value,control) => gate.run(agentPhases,async () => {
        const request = githubToolReadRequest.parse(value);
        return gate.withCanonicalAdmission("execute",async () => {
          const ordinal = request.receipt.ordinal === 1 ? 2 : 1;
          await verifyGitHubCanonicalAdmission(async value => (await executionFor(value)).inspectExecution(proof,value,control),request,[
            { ...request,connectorId:"isolation-"+gate.bootstrap.nonce },
            { ...request,arguments:{ ...request.arguments,repositoryId:scope.excludedRepositoryId } },
            { ...request,receipt:{ ...request.receipt,ordinal,attemptId:request.receipt.invocationId+":a"+ordinal } }
          ]);
        },async () => (await executionFor(request)).execute(proof,request,control));
      }),
      retrieve: (proof,value,control) => gate.run(agentPhases,async () => {
        const request = githubRetrievalRequest.parse(value);
        return (await forConnector(request.workspaceId,request.connectorId)).tools.retrieve(proof,request,control);
      }),
      disclose: (proof,value,control) => gate.run(agentPhases,async () => {
        const request = githubDisclosureRequest.parse(value);
        const connectorId = await disclosureConnector(request);
        return (await forConnector(request.workspaceId,connectorId)).tools.disclose(proof,request,control);
      })
    },
    sources: {
      inventory: (proof,value,control) => {
        const request = githubInventoryRequest.parse(value);
        return gate.run(request.workspaceId === scope.knowledgeWorkspaceId ? knowledgePhases : agentPhases,async () =>
          (await forConnector(request.workspaceId,request.connectorId)).sources.inventory(proof,request,control));
      },
      snapshot: (proof,value,control) => gate.run(knowledgePhases,async () => {
        const request = githubSnapshotRequest.parse(value);
        const sources = (await forConnector(request.workspaceId,request.connectorId)).sources;
        return gate.withCanonicalAdmission("snapshot",async () => {
          const sourceRevision = request.sourceRevision === 1 ? 2 : request.sourceRevision-1;
          await verifyGitHubCanonicalAdmission(value => sources.inspectSnapshot(proof,value,control),request,[{ ...request,sourceRevision }]);
        },() => sources.snapshot(proof,request,control));
      })
    }
  });
  return { channel,isolationConfirmation:isolation.confirmation,
    management: createGitHubManagementHttps({ tls: input.tls,origin: manifest.edge.origin,ids,context: management }) };
}
