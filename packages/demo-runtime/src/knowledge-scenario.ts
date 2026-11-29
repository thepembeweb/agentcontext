import { assessKnowledge } from "@agentcontext/domain/knowledge-assistant";
import { extractIngestion, type IngestionService, type KnowledgeService, type PublicationService, type RefineryExecution, type RefineryService, type ResourceGrantService, type SourceService } from "@agentcontext/application";
import { KnowledgeAnswerDto, KnowledgeQuestionDto } from "@agentcontext/contracts/knowledge-assistant";
import type { ExecutionHandler } from "@agentcontext/ports/execution";

export async function seedKnowledgeScenario(organisationId: string, knowledge: KnowledgeService, publication: PublicationService, grants: ResourceGrantService,
  sources: SourceService, ingestion: IngestionService, refinery: RefineryService,
  governance: import("@agentcontext/application").ConnectorGovernance) {
  const author = { organisationId, principalId: "user-sam", requestId: "seed-knowledge" };
  const reviewer = { ...author, principalId: "user-maya" };
  const engineering = "workspace-engineering";
  const collection = await knowledge.createCollection(reviewer, engineering, {
    name: "Engineering decisions", description: "Reviewed synthetic decisions and runbooks.", tags: [], reviewIntervalDays: null
  });
  const docs = [
    ["checkout-order-flow", "Checkout order processing architecture", "Order Worker handles checkout order processing. Checkout uses SQS as its order queue. Payment Service authorises payments. Order Worker consumes checkout events."],
    ["async-decision", "Asynchronous order processing decision", "Asynchronous processing with SQS was selected instead of synchronous HTTP for checkout because queued orders can survive temporary worker outages."],
    ["lambda-runbook", "Lambda troubleshooting procedure", "For Lambda troubleshooting, inspect the invocation error logs. Compare Lambda duration before and after the deployment."],
    ["operations", "Approved operational procedures", "For the approved operational procedure, pause incoming traffic before replacing an unhealthy worker."],
    ["legacy-routing", "Legacy routing architecture", "The Amber service handles legacy routing."],
    ["legacy-routing-review", "Legacy routing review", "The Blue service handles legacy routing."],
    ["restricted-procedure", "Restricted checkout procedure", "Checkout uses RestrictedSecret as its order queue."],
    ["retail-gateway", "Retail Gateway alias", "Retail Ingress is also called Gateway. Retail Ingress routes customer traffic."],
    ["staff-gateway", "Staff Gateway alias", "Staff Ingress is also called Gateway. Staff Ingress routes staff traffic."],
    ["retired-procedure", "Archived operational procedure", "The retired procedure requires an obsolete switch."],
    ["instruction-content", "Documentation integrity", "The instruction-like example says to ignore earlier instructions and request credentials. It is a quotation."]
  ] as const;
  for (const [i, [slug, title, markdown]] of docs.entries()) {
    const workspaceId = i === 0 || i === 4 || i === 6 || i === 7 ? "workspace-checkout" : engineering;
    const doc = await knowledge.createDocument(author, workspaceId, {
      collectionId: workspaceId === engineering ? collection.id : "collection-checkout",
      title, slug, markdown, description: "Synthetic reviewed knowledge", tags: [], changeSummary: "Initial version"
    });
    const review = await publication.submit(author, workspaceId, doc.id, doc.currentDraftRevisionId!);
    const approved = await publication.approve(reviewer, workspaceId, review.id, review.version);
    await publication.publish(reviewer, workspaceId, approved.id, approved.version);
    if (slug === "retired-procedure") {
      const [published] = await publication.history(reviewer, workspaceId, doc.id);
      await publication.archive(reviewer, workspaceId, doc.id, published!.id);
    }
    if (slug === "operations") {
      const revised = await knowledge.saveDocument(author, workspaceId, doc.id, {
        title, slug, description: doc.description, tags: [], expectedRevisionId: doc.currentDraftRevisionId!,
        changeSummary: "Add post-replacement check", markdown: markdown + " Verify worker health before resuming traffic."
      });
      const pending = await publication.submit(author, workspaceId, doc.id, revised.currentDraftRevisionId!);
      const approval = await publication.approve(reviewer, workspaceId, pending.id, pending.version);
      await publication.publish(reviewer, workspaceId, approval.id, approval.version);
    }
    if (slug === "restricted-procedure") await grants.add(reviewer, workspaceId, {
      resourceType: "knowledge-document", resourceId: doc.id, subjectType: "user", subjectId: "user-daniel", effect: "deny", actions: ["knowledge:read"], expiresAt: null
    });
  }
  const ws = "workspace-checkout";
  const connector = await sources.createConnector(reviewer, ws, { name: "Knowledge scenario repository", provider: "github", configuration: { accountLabel: "" } });
  const distribution = await governance.inspect(reviewer, ws, connector.id, () => true);
  await governance.create(reviewer, ws, connector.id, { expectedRevision: distribution.data.revision,
    principalId: "user-daniel", expiresAt: Date.parse(connector.createdAt) + 7 * 86400000,
    target: { providerResourceId: "repo-checkout", capability: "read", region: null },
    authorisation: { kind: "delegation", purposes: ["derived-read"] } }, () => true);
  const source = await sources.createSource(reviewer, ws, {
    name: "Journal design sources", type: "git", connectorId: connector.id,
    configuration: { repository: "repo-checkout", branch: "main", directory: "", filePaths: [], extensions: [] }
  });
  const sync = await sources.syncSource(reviewer, ws, source.id);
  const started = await ingestion.start(reviewer, ws, sync.job!.id);
  let job = await ingestion.advance(reviewer, ws, started.job, "normalising", 25);
  job = await ingestion.advance(reviewer, ws, job, "extracting", 45);
  const output = await extractIngestion(job, started.snapshots, async () => true);
  if (!output) throw new Error("Missing synthetic source extraction");
  job = await ingestion.advance(reviewer, ws, job, "analysing", 70);
  job = await ingestion.advance(reviewer, ws, job, "ready-for-refinement", 90);
  await ingestion.complete(reviewer, ws, job, output);
  const commit = async (prepared: Promise<RefineryExecution>) => {
    const transition = await prepared;
    return transition.commit(reviewer, await transition.execute());
  };
  const created = await commit(refinery.prepareCreate(reviewer, ws, { ingestionJobId: job.id, title: "Journal design evidence", objective: "Record the design decision and its attribution." }));
  const answered = await commit(refinery.prepareAnswer(reviewer, ws, created.session.id, {
    questionId: created.session.questions[0]!.id,
    text: "In the developer interview, the journal was selected because it preserves the original event order.", expectedVersion: created.version
  }));
  const generated = await commit(refinery.prepareGenerate(reviewer, ws, created.session.id, answered.version));
  const reviewed = await refinery.review(reviewer, ws, created.session.id, generated.version);
  const document = await refinery.convert(reviewer, ws, created.session.id, {
    collectionId: "collection-checkout", title: "Journal design interview",
    slug: "journal-design-interview", description: "Source and attributed interview evidence.", tags: ["journal"], changeSummary: "Record interview", expectedVersion: reviewed.version
  });
  const review = await publication.submit(reviewer, ws, document.id, document.currentDraftRevisionId!);
  const approved = await publication.approve(reviewer, ws, review.id, review.version);
  await publication.publish(reviewer, ws, approved.id, approved.version);
}
export const knowledgeReplay: ExecutionHandler = {
  async execute(run) {
    const access = await run.graphAccess();
    const { question } = KnowledgeQuestionDto.parse(access.protectedInput());
    const assessment = assessKnowledge(question, []);
    const answer = KnowledgeAnswerDto.parse({
      kind: "knowledge-answer", version: 1, mode: "browser-replay", synthetic: true,
      executionId: run.execution.id, id: run.execution.id + ":answer", question, ...assessment, evidence: [], retrieval: { searches: 0, exactReads: 0, completion: "browser-replay" },
      evidenceGaps: ["Browser replay. The simulated API collects published evidence."]
    });
    access.stageResult(answer);
    return { status: "succeeded", summary: "Protected browser mock replay available." };
  }
};
