export { MongoCredentialLifecycle, type CredentialPermission, type CredentialVerifier } from "./credential-lifecycle";
export { MongoAwsSetup, fenceAwsSetupAuthority, type AwsOnboardingProvider } from "./aws-setup";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import { MongoInfrastructure, type MongoSettings, type Diagnostic } from "./connection";
import { MongoConnectorMigrations } from "./connector-migration";
import { verifyFoundation } from "./migrations";
import { MongoAuditEvents, MongoResourceGroups, WriteBoundary, type Authority } from "./records";
export { MongoSuspensionRecovery, type SuspensionClaim } from "./suspension-recovery";
export { pilotMongoRole, verifyPilotMongoIsolation } from "./pilot-roles";
export { verifyGitHubAcceptanceDatabaseRoles } from "./github-acceptance-roles";
export { gitHubWorkspaceContentRevision } from "./github-iam-fence";
export { MongoInfrastructure, pilotMongoSettings, settings } from "./connection";
export { PersistenceError } from "./errors";
export { MongoExecutionOutbox } from "./outbox";
export { MongoArtifacts } from "./task-artifacts";
export { MongoArtifactUploads } from "./task-uploads";
export { retireTaskSchedules } from "./task-retention";
export { MongoTaskNotifications } from "./task-notifications";
export { MongoTriggers, reconcileTaskSchedules, type TaskOwner } from "./task-triggers";
export { applyMigrations, migrationStatus, verifyFoundation, verifyIndexes, validateRecords } from "./migrations";
export type { MongoSettings, Diagnostic } from "./connection";
export type { Authority } from "./records";
export { advanceWorkspaceRevision, lockWorkspaceMode } from "./records";
export type { Attribution, Reviewed, Scope } from "./schema";
export { attribution as attributionSchema, revision as revisionSchema } from "./schema";
export { IamState, bootstrapIdentity } from "./iam-state";
export { IamAuthentication, loginThrottle, clearThrottle } from "./iam-auth";
export { IamPlatform } from "./iam-platform";
export { appendAudit, WriteBoundary, MongoResourceGroups, MongoAuditEvents } from "./records";
export { MongoConnectorMigrations } from "./connector-migration";
export { fingerprint } from "./schema";
export { AtlasSearch, lexicalIndex, vectorIndex } from "./atlas-search";
export { MongoRetrieval } from "./production-retrieval";
export type { TransactionContext } from "./transaction";
export { MongoExecutionStore, type ExecutionAuthority } from "./execution-store";
export { MongoGraphState } from "./execution-graph";
export { MongoExecutionTools, currentAwsToolDisclosure, type AwsDisclosureAuthority, type SignedAwsDisclosure, type ToolCheck } from "./execution-tools";
export { awsProjectionSeal, awsProjectionKeyDigest, awsProjectionTrust, awsProjectionSigner, type AwsProjectionTrust } from "./aws-projection";
export { githubDisclosureBasis, githubDisclosureRequestDigest, type GitHubDisclosureChannel } from "./github-execution-disclosure";
export { currentExecutionPolicy, MongoExecutionApprovals, MongoExecutionPolicies } from "./execution-governance";
export { KnowledgeRequest } from "./knowledge-state";
export { sealGitHubSource } from "./github-source-acquisition";
export { resumeConfluenceSource, sealConfluenceSource, type ConfluenceSourceFence } from "./confluence-source-seal";
export { MongoConfluencePublicationReviews, type SyntheticConfluenceReviewEntitlements } from "./confluence-publication-review";
export { MongoKnowledgeDocuments } from "./knowledge-documents";
export { MongoKnowledgeSources, type ManagedSourceFixture } from "./knowledge-sources";
export { MongoRefinery } from "./knowledge-refinery";
export { MongoPublication } from "./knowledge-publication";
export { MongoKnowledgeEvaluation } from "./knowledge-evaluation";

export async function openRepositories(config: MongoSettings, dependencies: { iam: Authority; clock: Clock; ids: IdGenerator; observe?: (event: Diagnostic) => void }) {
  const runtime = await MongoInfrastructure.open(config,dependencies.observe);
  try {
    await verifyFoundation(runtime.db);
    const boundary = new WriteBoundary(runtime,dependencies.clock,dependencies.iam);
    return { audit: new MongoAuditEvents(runtime), groups: new MongoResourceGroups(boundary),
      migrations: new MongoConnectorMigrations(boundary,dependencies.ids), close: () => runtime.close() };
  } catch (error) { await runtime.close(); throw error; }
}
export type { ExecutionUnit } from "./execution-unit";
export { readAuthorityInterval, taskConsentContinuity } from "./execution-history";
