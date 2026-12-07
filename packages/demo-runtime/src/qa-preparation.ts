import type { AgentManagementService, AgentTasks, AwsConnectorService, ConnectorGovernance, KnowledgeService, PublicationService, RequestActor, SourceService } from "@agentcontext/application";
import { AgentTaskConfigurationDto, GitHubManagementCommand, TemplatePublicationDto, type GitHubManagedStatus, type GitHubManagement } from "@agentcontext/contracts";
import { awsAccessProfile } from "@agentcontext/domain";
import type { Clock } from "@agentcontext/ports";

import { checkoutConnectorId, checkoutLambda } from "./agent-composition";

const checkoutRepository = 60;
const runbooksRepository = 61;

export async function prepareQaGitHub(
  management: (actor: { organisationId: string; principalId: string; requestId: string }, sessionId: string) => GitHubManagement,
  organisationId: string, principalId: string, clock: Clock, workspaceId?: string
): Promise<GitHubManagedStatus> {
  const requestId = workspaceId ? "qa-independent-github" : "qa-managed-github";
  const service = management({ organisationId, principalId, requestId }, requestId);
  const scope = workspaceId ? { workspaceId } : {};
  let setup = await service.create(scope, workspaceId
    ? { operationId: requestId, authentication: "github-fine-grained-token", expiresAt: clock.now().getTime() + 7 * 86400000 }
    : { operationId: requestId, authentication: "github-installation" });
  const revisions = () => ({ setupRevision: setup.setupRevision, accessRevision: setup.accessRevision });
  async function transition(input: Record<string, unknown>) {
    const result = await service.operate(scope, setup.id, GitHubManagementCommand.parse(
      input.operation === "complete-installation" ? input : { ...revisions(), ...input }
    ));
    if (result.kind !== "status") throw new Error("Unexpected synthetic GitHub setup transition");
    setup = result.setup;
  }
  if (workspaceId) {
    setup = await service.submitPat(workspaceId, setup.id, { ...revisions(), token: "github_pat_" + "fixture".repeat(5) });
  } else {
    await transition({ operation: "admit-app" });
    const callback = await service.operate(scope, setup.id, { operation: "begin-installation", ...revisions() });
    if (callback.kind !== "fixture-installation") throw new Error("Synthetic GitHub installation was unavailable");
    setup = callback.setup;
    await transition({ operation: "complete-installation", state: callback.state, installationId: callback.installationId });
  }
  await transition({ operation: "select", repositoryIds: workspaceId ? [checkoutRepository] : [checkoutRepository, runbooksRepository] });
  await transition({ operation: "verify" });
  const target = workspaceId ?? "workspace-platform";
  await transition({ operation: "enroll", workspaceId: target, repositoryIds: [checkoutRepository] });
  await transition({ operation: "activate", workspaceId: target });
  if (!workspaceId) await transition({ operation: "enroll", workspaceId: "workspace-engineering", repositoryIds: [runbooksRepository] });
  return setup;
}

export async function prepareQaIndependentAws(service: AwsConnectorService, organisationId: string) {
  const workspace = "workspace-qa-repository";
  const actor = { principalId: "user-priya", organisationId, requestId: "qa-independent-aws" };
  const connector = await service.create(actor, workspace, { name: "QA Independent checkout AWS", accountId: "000000000000",
    partition: "aws", enabledRegions: ["eu-west-1"], accessProfile: awsAccessProfile, authentication: "workspace-role" });
  await service.operate(actor, workspace, connector.id, { operation: "verify", expectedRevision: connector.accessRevision });
}

export async function prepareQaKnowledgeReview(organisationId: string, knowledge: KnowledgeService, publication: PublicationService) {
  const workspaceId = "workspace-checkout";
  const author = { organisationId, principalId: "user-sam", requestId: "qa-pending-knowledge-review" };
  const document = await knowledge.createDocument(author, workspaceId, {
    collectionId: "collection-checkout", title: "Checkout incident review", slug: "qa-checkout-incident-review",
    description: "Synthetic draft awaiting independent review", tags: ["checkout"], changeSummary: "Initial incident notes",
    markdown: "Confirm the checkout queue consumes retry messages before approving this procedure."
  });
  if (!document.currentDraftRevisionId) throw new Error("Missing QA review draft");
  await publication.submit(author, workspaceId, document.id, document.currentDraftRevisionId);
}

export async function prepareQaRepositoryProfile(management: AgentManagementService, organisationId: string,
  generation: number, connectorId: string) {
  const actor = { organisationId, principalId: "user-daniel", requestId: "qa-repository-profile" };
  await management.publish(actor, "workspace-platform", TemplatePublicationDto.parse({
    fromTemplate: {
      template: { id: "github-repository-investigation", version: 1 }, generation, optionalTools: [], optionalSkills: [],
      inputs: { name: "QA Repository Investigator", connectorId, repositoryIds: [String(checkoutRepository)] }
    },
    profileId: null, expectedRevision: 0, expectedVersionId: null
  }));
}

export async function prepareQaRunbooksSource(service: SourceService, organisationId: string, connectorId: string) {
  const workspaceId = "workspace-engineering";
  const actor = { organisationId, principalId: "user-maya", requestId: "qa-runbooks-source" };
  const source = await service.createSource(actor, workspaceId, {
    name: "QA Managed Runbooks README", connectorId, type: "git",
    configuration: { repository: String(runbooksRepository), branch: "main", directory: "docs", filePaths: ["docs/README.md"], extensions: [] }
  });
  const synced = await service.syncSource(actor, workspaceId, source.id);
  if (!synced.job) throw new Error("Missing QA Runbooks ingestion job");
}

export async function prepareQaTaskDraft(tasks: AgentTasks, governance: ConnectorGovernance, issuer: RequestActor,
  owner: RequestActor, workspaceId: string, generation: number, current: () => boolean) {
  const profile = { agentProfileId: "agent-lambda-investigator", agentProfileVersionId: "agent-lambda-investigator-v2", selectionRevision: 0 };
  let scope = (await governance.inspect(issuer, workspaceId, checkoutConnectorId, current)).data;
  const consentIds: string[] = [];
  const targets = scope.targets.filter(target => target.providerResourceId === checkoutLambda);
  for (const target of targets) {
    scope = (await governance.create(issuer, workspaceId, checkoutConnectorId, {
      expectedRevision: scope.revision, principalId: owner.principalId, target, expiresAt: scope.observedAt + 7 * 86400000,
      authorisation: { ...profile, kind: "background-consent", delegationId: null }
    }, current)).data;
    const grant = scope.grants.at(-1);
    if (!grant) throw new Error("Missing QA task connector consent");
    consentIds.push(grant.id);
  }
  const configuration = AgentTaskConfigurationDto.parse({
    name: "QA weekday checkout review", instructions: "Inspect the selected checkout Lambda duration.",
    trigger: { ...profile, consentIds, investigation: { question: "What is the checkout Lambda duration?" },
      schedule: { kind: "calendar", timeZone: "UTC", localTime: "09:00", weekday: "weekdays" } },
    condition: { kind: "threshold", metric: "lambda.duration.p95", unit: "ms", operator: "gt", value: 400 },
    notificationPolicy: { kind: "first_match", destination: { kind: "collection" } },
    stopRule: { kind: "schedule" }, requestedBudgets: { maxSteps: 30, maxToolInvocations: 20, maxDurationMs: 20000, maxRetries: 1 }
  });
  await tasks.review(owner, workspaceId, { generation, configuration }, current);
  await tasks.create(owner, workspaceId, { generation, configuration, operationId: "qa-weekday-checkout",
    confirmed: true, activate: false }, current);
}
