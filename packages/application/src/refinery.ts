import type { Claim, DocumentProvenance, DocumentRevision, Evidence, IngestionJob, KnowledgeDocument, RefinementSession, RefineryAssessment, RefineryRecord } from "@agentcontext/domain";
import type { AuthorisationService, AuthorisationWriteProof, Clock, IdGenerator, KnowledgeReader, RefineryDirectory, RefineryTransactions } from "@agentcontext/ports";
import type { AuditAction, AuditService } from "./audit";
import type { IngestionService } from "./ingestion";
import { initialRefineryPrompt, nextRefineryPrompt, questionEvidenceTarget, type RefineryPrompt } from "./refinery-workflow";
import { AuthorisationStateChangedError } from "./authorisation";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";

type Workflow = (transition: () => Promise<RefineryRecord>) => Promise<RefineryRecord>;
type CreateInput = { ingestionJobId: string; title: string; objective: string };
type AnswerInput = { questionId: string; text: string; expectedVersion: number };
type AssessmentInput = { targetId: string; rationale: string; evidenceIds: string[]; expectedVersion: number } & (
  | { target: "claim"; status: Claim["verificationStatus"] }
  | { target: "gap" | "contradiction"; status: "open" | "resolved" }
);
type ConversionInput = { collectionId: string; title: string; slug: string; description: string; tags: string[]; changeSummary: string; expectedVersion: number };

async function contentHash(markdown: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(markdown));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface RefineryExecution {
  execute(): Promise<RefineryRecord>;
  commit(actor: RequestActor, result: RefineryRecord): Promise<RefineryRecord>;
}

export class RefineryService {
  constructor(private readonly deps: {
    reader: RefineryDirectory; knowledge: KnowledgeReader; transactions: RefineryTransactions; ingestion: IngestionService;
    authorisation: AuthorisationService; clock: Clock; ids: IdGenerator; audit: AuditService; workflow: Workflow;
  }) {}

  async list(actor: RequestActor, workspaceId: string): Promise<readonly RefineryRecord[]> {
    const jobs = await this.deps.ingestion.list(actor, workspaceId);
    const visible = new Set(jobs.map((job) => job.id));
    const records = await this.deps.reader.list(workspaceId);
    const refreshed = new Set((await this.deps.ingestion.list(actor, workspaceId)).map((job) => job.id));
    return records.filter((record) => visible.has(record.ingestionJobId) && refreshed.has(record.ingestionJobId));
  }

  async filterDocumentProvenance(actor: RequestActor, workspaceId: string, documents: readonly KnowledgeDocument[]): Promise<{
    documents: readonly KnowledgeDocument[];
    accessRevision: number;
    validUntil: number | null;
  }> {
    const derived = documents.filter((document) => document.refinerySource !== null);
    if (derived.length === 0) {
      return { documents, accessRevision: await this.deps.ingestion.currentAccessRevision(actor, workspaceId), validUntil: null };
    }

    const sessions = new Set(derived.flatMap(document => document.refinerySource ? [document.refinerySource.sessionId] : []));
    const found = await Promise.all([...sessions].map(id => this.deps.reader.find(workspaceId,id)));
    const records = found.filter((record): record is RefineryRecord => record !== null && record.session.workspaceId === workspaceId);
    const visibleJobs = await this.deps.ingestion.filterVisibleJobsWithValidity(actor, workspaceId,
      records.map((record) => record.ingestionJobId));
    const visibleJobsById = new Map(visibleJobs.map((entry) => [entry.job.id, entry]));
    const jobsBySession = new Map(records.flatMap((record) => {
      const entry = visibleJobsById.get(record.ingestionJobId);
      return entry?.job.workspaceId === workspaceId && record.session.sourceSnapshotIds.length === entry.job.snapshotIds.length &&
        record.session.sourceSnapshotIds.every((id,index) => entry.job.snapshotIds[index] === id)
        ? [[record.session.id, entry] as const] : [];
    }));
    const allowed = documents.filter((document) => document.refinerySource === null ||
      jobsBySession.get(document.refinerySource.sessionId)?.job.sourceId === document.refinerySource.sourceId);
    // The earliest originating grant deadline among retained derived documents, so provenance
    // expiry participates in downstream authorisation proofs.
    const deadlines = allowed.flatMap((document) => {
      const entry = document.refinerySource ? jobsBySession.get(document.refinerySource.sessionId) : undefined;
      return entry && entry.validUntil !== null ? [entry.validUntil] : [];
    });
    return {
      documents: allowed,
      accessRevision: await this.deps.ingestion.currentAccessRevision(actor, workspaceId),
      validUntil: deadlines.length ? Math.min(...deadlines) : null
    };
  }

  async get(actor: RequestActor, workspaceId: string, id: string): Promise<RefineryRecord> {
    const record = await this.record(workspaceId, id);
    await this.deps.ingestion.get(actor, workspaceId, record.ingestionJobId);
    return record;
  }

  async prepareCreate(actor: RequestActor, workspaceId: string, input: CreateInput): Promise<RefineryExecution> {
    if (!input.title.trim() || input.title.length > 200 || !input.objective.trim() || input.objective.length > 1000) {
      throw new PlatformInvalidInputError("Title and objective are required");
    }
    await this.deps.authorisation.requireForWrite({ ...actor, workspaceId, action: "knowledge:create" });
    const job = await this.deps.ingestion.get(actor, workspaceId, input.ingestionJobId);
    const source = await this.deps.ingestion.output(actor, workspaceId, job.id);
    if (source.claims.length >= 1000 || source.gaps.length > 1000 || source.contradictions.length > 1000) {
      throw new PlatformConflictError("Source contains too many claims, gaps or contradictions for a refinement session");
    }
    const sourceAccess = await this.deps.ingestion.access(actor, workspaceId, job, false);
    const now = this.deps.clock.now().toISOString();
    const sessionId = this.deps.ids.next("refinement");
    const claims: Claim[] = [];
    const evidence: Evidence[] = [];
    for (const candidate of source.claims) {
      const snapshot = source.sources.find((item) => item.snapshotId === candidate.snapshotId);
      const original = sourceAccess.snapshots.find((item) => item.id === candidate.snapshotId);
      if (!snapshot || !original) throw new PlatformConflictError("Missing source evidence");
      const evidenceId = this.deps.ids.next("evidence");
      evidence.push({ id: evidenceId, workspaceId, type: "source", sourceSnapshotId: snapshot.snapshotId,
        sourceLocator: snapshot.sourceLocator, sourceRevision: snapshot.sourceRevision, sourceExcerpt: candidate.excerpt,
        interviewAnswerId: null, capturedAt: original.capturedAt, verificationStatus: "unverified" });
      claims.push({ id: this.deps.ids.next("claim"), workspaceId, refinementSessionId: sessionId,
        statement: candidate.statement, classification: "source", verificationStatus: "unverified", evidenceIds: [evidenceId], createdAt: now });
    }
    const questionId = this.deps.ids.next("question");
    const gapIds = source.gaps.map(() => this.deps.ids.next("gap"));
    const contradictionIds = source.contradictions.map(() => this.deps.ids.next("contradiction"));
    return { execute: () => this.deps.workflow(async () => {
      const prompt = initialRefineryPrompt(source, input.objective.trim());
      const question = { id: questionId, text: prompt.text, rationale: prompt.rationale };
      const session: RefinementSession = { id: sessionId, workspaceId, title: input.title.trim(), objective: input.objective.trim(),
        sourceSnapshotIds: [...job.snapshotIds], status: "awaiting-answer", currentStage: "awaitHumanAnswer",
        questions: [question], answers: [], claimIds: claims.map((item) => item.id), evidenceIds: evidence.map((item) => item.id),
        unresolvedGapIds: gapIds, draftRevisionId: null,
        createdBy: actor.principalId, createdAt: now, updatedAt: now };
      return { session, ingestionJobId: job.id, source, claims, evidence, gaps: [...source.gaps], gapIds,
        contradictions: [...source.contradictions], contradictionIds, questionEvidence: [], assessments: [],
        promptMode: prompt.mode, draftMarkdown: null, version: 1 };
    }), commit: async (current, transitioned) => {
      const createProof = await this.deps.authorisation.requireForWrite({ ...current, workspaceId, action: "knowledge:create" });
      return this.commit(current, null, transitioned, job, "refinery:create", createProof);
    } };
  }

  async prepareAnswer(actor: RequestActor, workspaceId: string, id: string, input: AnswerInput): Promise<RefineryExecution> {
    const previous = await this.get(actor, workspaceId, id);
    this.version(previous, input.expectedVersion);
    const question = previous.session.questions.at(-1);
    if (previous.session.status !== "awaiting-answer" || !question || question.id !== input.questionId || !previous.promptMode) {
      throw new PlatformConflictError("The question is no longer active");
    }
    if (previous.session.claimIds.length >= 1000 || previous.session.evidenceIds.length >= 1000 ||
        previous.session.answers.length >= 1000 || previous.session.questions.length >= 1000) {
      throw new PlatformConflictError("Refinement session has reached its evidence limit");
    }
    if (!input.text.trim() || input.text.length > 10000) throw new PlatformInvalidInputError("Answer is required");
    const now = this.deps.clock.now().toISOString();
    const answerId = this.deps.ids.next("answer");
    const evidenceId = this.deps.ids.next("evidence");
    const claimId = this.deps.ids.next("claim");
    const nextQuestionId = this.deps.ids.next("question");
    const prompt: RefineryPrompt = { text: question.text, rationale: question.rationale, mode: previous.promptMode };
    const linkedTarget = questionEvidenceTarget(previous.source, question.text);
    const targetId = linkedTarget && (linkedTarget.target === "gap" ? previous.gapIds[linkedTarget.index] : previous.contradictionIds[linkedTarget.index]);
    if (linkedTarget && !targetId) throw new PlatformConflictError("Question evidence target is missing");
    return { execute: () => this.deps.workflow(async () => {
      const next = nextRefineryPrompt(prompt, input.text, previous.source, previous.session.questions.map((item) => item.text));
      const questions = next ? [...previous.session.questions, { id: nextQuestionId, text: next.text, rationale: next.rationale }]
        : previous.session.questions;
      return { ...previous, version: previous.version + 1, promptMode: next?.mode ?? null,
      questionEvidence: linkedTarget && targetId ? [...previous.questionEvidence, { target: linkedTarget.target, targetId, evidenceId }]
        : previous.questionEvidence,
      session: { ...previous.session, questions, answers: [...previous.session.answers, {
        id: answerId, questionId: question.id, text: input.text.trim(), answeredBy: actor.principalId, answeredAt: now
      }], claimIds: [...previous.session.claimIds, claimId], evidenceIds: [...previous.session.evidenceIds, evidenceId],
      status: next ? "awaiting-answer" : "active", currentStage: next ? "awaitHumanAnswer" : "readyToGenerate", updatedAt: now },
      claims: [...previous.claims, { id: claimId, workspaceId, refinementSessionId: id, statement: input.text.trim(),
        classification: "interview", verificationStatus: "unverified", evidenceIds: [evidenceId], createdAt: now }],
      evidence: [...previous.evidence, { id: evidenceId, workspaceId, type: "interview", sourceSnapshotId: null,
        sourceLocator: null, sourceRevision: null, sourceExcerpt: null, interviewAnswerId: answerId,
        capturedAt: now, verificationStatus: "unverified" }] };
    }), commit: (current, updated) => this.persist(current, previous, updated, "refinery:answer") };
  }

  async prepareGenerate(actor: RequestActor, workspaceId: string, id: string, expectedVersion: number): Promise<RefineryExecution> {
    const previous = await this.get(actor, workspaceId, id);
    this.version(previous, expectedVersion);
    if (previous.session.status === "in-review" || previous.session.status === "completed" || previous.session.status === "cancelled") {
      throw new PlatformConflictError("Session cannot generate a draft");
    }
    if (previous.draftMarkdown !== null) throw new PlatformConflictError("A draft already exists; edit it instead");
    const updatedAt = this.deps.clock.now().toISOString();
    return { execute: () => this.deps.workflow(async () => {
      const entries = previous.claims.map((claim) => `- ${claim.statement} [Evidence: ${claim.evidenceIds.join(", ")}] (${claim.verificationStatus})`);
      const open = [
        ...previous.gaps.filter((_, index) => previous.session.unresolvedGapIds.includes(previous.gapIds[index]!)),
        ...previous.contradictions.filter((_, index) => {
          const review = [...previous.assessments].reverse().find((item) =>
            item.target === "contradiction" && item.targetId === previous.contradictionIds[index]);
          return review?.status !== "resolved";
        }).map((item) => item.description)
      ];
      if (previous.session.status === "awaiting-answer") {
        const question = previous.session.questions.at(-1);
        if (question) open.push(question.text);
      }
      const objective = previous.session.objective.toLowerCase();
      const headings = /troubleshoot/.test(objective) ? ["Observed behaviour and symptoms", "Diagnosis and recovery"]
        : /incident/.test(objective) ? ["Incident context", "Response and lessons"]
        : /runbook/.test(objective) ? ["Operational context and failure modes", "Operational procedures"]
        : /decision|adr/.test(objective) ? ["Decision context and rationale", "Alternatives and consequences"]
        : /business|process/.test(objective) ? ["Process and responsibilities", "Exceptions and dependencies"]
        : /onboarding/.test(objective) ? ["System context for onboarding", "Getting started"]
        : /behaviour|behavior/.test(objective) ? ["Current system behaviour", "Exceptions and constraints"]
        : ["Architecture and system behaviour", "Dependencies and constraints"];
      const markdown = `# ${previous.session.title}\n\n## Objective\n\n${previous.session.objective}\n\n## ${headings[0]}\n\n${entries.join("\n") || "No candidate claims."}\n\n## ${headings[1]}\n\nNot yet established; requires human review.\n\n## Open questions and conflicts\n\n${open.map((item) => `- ${item}`).join("\n") || "No detected gaps."}\n`;
      if (markdown.length > 500000) throw new PlatformConflictError("Generated draft is too large");
      return { ...previous, version: previous.version + 1, draftMarkdown: markdown,
        session: { ...previous.session, currentStage: "draft", updatedAt } };
    }), commit: (current, updated) => this.persist(current, previous, updated, "refinery:generate") };
  }

  async assess(actor: RequestActor, workspaceId: string, id: string, input: AssessmentInput): Promise<RefineryRecord> {
    const previous = await this.get(actor, workspaceId, id);
    this.version(previous, input.expectedVersion);
    if (previous.session.status === "in-review" || previous.session.status === "completed" || previous.session.status === "cancelled") {
      throw new PlatformConflictError("Session is not editable");
    }
    if (previous.assessments.length >= 10000) throw new PlatformConflictError("Assessment history is full");
    if (!input.rationale.trim() || input.rationale.length > 1000 ||
        new Set(input.evidenceIds).size !== input.evidenceIds.length ||
        input.evidenceIds.some((evidenceId) => !previous.evidence.some((item) => item.id === evidenceId))) {
      throw new PlatformInvalidInputError("A rationale and valid, unique evidence references are required");
    }
    const claim = input.target === "claim" ? previous.claims.find((item) => item.id === input.targetId) : undefined;
    if ((input.target === "claim" && !claim) ||
        (input.target === "gap" && !previous.gapIds.includes(input.targetId)) ||
        (input.target === "contradiction" && !previous.contradictionIds.includes(input.targetId))) {
      throw new PlatformNotFoundError("Assessment target not found");
    }
    if ((input.status === "resolved" || input.status === "verified" || input.status === "supported") && input.evidenceIds.length === 0) {
      throw new PlatformInvalidInputError("This assessment requires evidence");
    }
    let additionalProof: AuthorisationWriteProof | undefined;
    if (input.target === "claim" && input.status === "verified") {
      const job = await this.deps.ingestion.get(actor, workspaceId, previous.ingestionJobId);
      additionalProof = await this.deps.authorisation.requireForWrite({ ...actor, workspaceId, action: "knowledge:publish",
        resource: { id: job.sourceId, workspaceId, type: "knowledge-source" } });
    }
    const now = this.deps.clock.now().toISOString();
    const assessmentCommon = { id: this.deps.ids.next("assessment"), targetId: input.targetId,
      rationale: input.rationale.trim(), evidenceIds: [...input.evidenceIds], reviewedBy: actor.principalId, reviewedAt: now };
    const assessment: RefineryAssessment = input.target === "claim"
      ? { ...assessmentCommon, target: input.target, status: input.status }
      : { ...assessmentCommon, target: input.target, status: input.status };
    const claims = input.target === "claim" ? previous.claims.map((item) => item.id === input.targetId
      ? { ...item, verificationStatus: input.status, evidenceIds: [...new Set([...item.evidenceIds, ...input.evidenceIds])] } : item)
      : previous.claims;
    if (claims.some((item) => item.evidenceIds.length > 1000)) throw new PlatformConflictError("Claim evidence limit reached");
    const unresolvedGapIds = input.target === "gap"
      ? input.status === "resolved" ? previous.session.unresolvedGapIds.filter((gapId) => gapId !== input.targetId)
        : previous.gapIds.filter((gapId) => gapId === input.targetId || previous.session.unresolvedGapIds.includes(gapId))
      : previous.session.unresolvedGapIds;
    return this.persist(actor, previous, { ...previous, claims, assessments: [...previous.assessments, assessment],
      version: previous.version + 1, session: { ...previous.session, unresolvedGapIds,
        currentStage: previous.draftMarkdown === null ? previous.session.currentStage : "reviewEvidence", updatedAt: now } },
    "refinery:assess", additionalProof);
  }

  async edit(actor: RequestActor, workspaceId: string, id: string, markdown: string, expectedVersion: number): Promise<RefineryRecord> {
    const previous = await this.get(actor, workspaceId, id);
    this.version(previous, expectedVersion);
    if (previous.draftMarkdown === null || !["active", "awaiting-answer"].includes(previous.session.status)) {
      throw new PlatformConflictError("Draft is not editable");
    }
    if (markdown.length > 500000) throw new PlatformInvalidInputError("Draft is too large");
    return this.persist(actor, previous, { ...previous, draftMarkdown: markdown, version: previous.version + 1,
      session: { ...previous.session, currentStage: "draft", updatedAt: this.deps.clock.now().toISOString() } }, "refinery:edit");
  }

  async review(actor: RequestActor, workspaceId: string, id: string, expectedVersion: number): Promise<RefineryRecord> {
    const previous = await this.get(actor, workspaceId, id);
    this.version(previous, expectedVersion);
    if (previous.draftMarkdown === null || !["active", "awaiting-answer"].includes(previous.session.status)) {
      throw new PlatformConflictError("Draft is not ready for review");
    }
    if (previous.session.currentStage !== "draft") throw new PlatformConflictError("Review and save the draft after refinement changes");
    return this.persist(actor, previous, { ...previous, version: previous.version + 1,
      session: { ...previous.session, status: "in-review", currentStage: "reviewDraft", updatedAt: this.deps.clock.now().toISOString() } },
    "refinery:review");
  }

  async convert(actor: RequestActor, workspaceId: string, id: string, input: ConversionInput): Promise<KnowledgeDocument> {
    const previous = await this.get(actor, workspaceId, id);
    this.version(previous, input.expectedVersion);
    if (previous.session.status !== "in-review" || previous.draftMarkdown === null ||
        previous.session.currentStage !== "reviewDraft") throw new PlatformConflictError("A reviewed draft is required");
    if (!input.title.trim() || input.title.length > 200 || !input.slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.slug) ||
        input.description.length > 1000 || input.tags.length > 50 || input.changeSummary.length > 1000 ||
        input.tags.some((tag) => !tag.trim() || tag !== tag.trim() || tag.length > 50)) {
      throw new PlatformInvalidInputError("Invalid document conversion");
    }
    const collection = await this.deps.knowledge.findCollection(workspaceId, input.collectionId);
    if (!collection || collection.status !== "active") throw new PlatformNotFoundError("Collection not found");
    const job = await this.deps.ingestion.get(actor, workspaceId, previous.ingestionJobId);
    await this.deps.ingestion.output(actor, workspaceId, job.id);
    const sourceAccess = await this.deps.ingestion.access(actor, workspaceId, job, true);
    const createProof = await this.deps.authorisation.requireForWrite({ ...actor, workspaceId, action: "knowledge:create" });
    const collectionProof = await this.deps.authorisation.requireForWrite({ ...actor, workspaceId, action: "knowledge:update",
      resource: { id: collection.id, workspaceId, type: "knowledge-collection" } });
    const sourceProof = await this.deps.authorisation.requireForWrite({ ...actor, workspaceId, action: "knowledge:read",
      resource: { id: job.sourceId, workspaceId, type: "knowledge-source" } });
    const provenance = new Map<string, DocumentProvenance>();
    for (const evidence of previous.evidence) {
      if (evidence.type === "source" && evidence.sourceSnapshotId) {
        provenance.set(`source:${evidence.sourceSnapshotId}`, { type: "source", referenceId: evidence.sourceSnapshotId });
      } else if (evidence.type === "interview" && evidence.interviewAnswerId) {
        provenance.set(`interview:${evidence.interviewAnswerId}`, { type: "interview", referenceId: evidence.interviewAnswerId });
      }
    }
    const provenanceEntries = [...provenance.values()].slice(0, 1000);
    const now = this.deps.clock.now().toISOString();
    const documentId = this.deps.ids.next("document");
    const revisionId = this.deps.ids.next("revision");
    const document: KnowledgeDocument = { id: documentId, organisationId: actor.organisationId, workspaceId,
      collectionId: collection.id, title: input.title.trim(), slug: input.slug, description: input.description,
      tags: [...input.tags], status: "draft", currentDraftRevisionId: revisionId, publishedRevisionId: null, searchableRevisionId: null,
      sourceNote: null, refinerySource: { sourceId: job.sourceId, sessionId: id },
      createdBy: actor.principalId, createdAt: now, updatedAt: now, archivedAt: null };
    const revision: DocumentRevision = { id: revisionId, documentId: documentId, workspaceId, revisionNumber: 1,
      parentRevisionId: null, markdown: previous.draftMarkdown, contentHash: await contentHash(previous.draftMarkdown),
      changeSummary: input.changeSummary, provenance: provenanceEntries, createdBy: actor.principalId, createdAt: now };
    const proof = this.combine(sourceAccess.proof, this.combine(createProof, this.combine(collectionProof, sourceProof)));
    const updated: RefineryRecord = { ...previous, version: previous.version + 1,
      session: { ...previous.session, status: "completed", currentStage: "completed", draftRevisionId: revisionId, updatedAt: now } };
    const audit = [
      this.deps.audit.createEvent({ organisationId: actor.organisationId, workspaceId, actorId: actor.principalId,
        action: "refinery:convert", resourceType: "refinement-session", resourceId: id, outcome: "success", requestId: actor.requestId,
        metadata: { revisionId } }),
      this.deps.audit.createEvent({ organisationId: actor.organisationId, workspaceId, actorId: actor.principalId,
        action: "knowledge-document:create", resourceType: "knowledge-document", resourceId: documentId, outcome: "success", requestId: actor.requestId }),
      this.deps.audit.createEvent({ organisationId: actor.organisationId, workspaceId, actorId: actor.principalId,
        action: "knowledge-revision:create", resourceType: "knowledge-revision", resourceId: revisionId, outcome: "success", requestId: actor.requestId })
    ];
    const result = await this.deps.transactions.convertRefinery(previous, updated, document, revision, audit, proof, this.deps.clock);
    if (result !== "created") throw new PlatformConflictError("Refinery session, source or collection changed");
    return document;
  }

  async cancel(actor: RequestActor, workspaceId: string, id: string, expectedVersion: number): Promise<RefineryRecord> {
    const previous = await this.get(actor, workspaceId, id);
    this.version(previous, expectedVersion);
    if (!["active", "awaiting-answer"].includes(previous.session.status)) throw new PlatformConflictError("Session cannot be cancelled");
    return this.persist(actor, previous, { ...previous, version: previous.version + 1,
      session: { ...previous.session, status: "cancelled", currentStage: "cancelled", updatedAt: this.deps.clock.now().toISOString() } },
    "refinery:cancel");
  }

  private async persist(actor: RequestActor, previous: RefineryRecord, updated: RefineryRecord, action: AuditAction,
    additionalProof?: AuthorisationWriteProof) {
    const job = await this.deps.ingestion.get(actor, previous.session.workspaceId, previous.ingestionJobId);
    return this.commit(actor, previous, updated, job, action, additionalProof);
  }

  private async commit(actor: RequestActor, previous: RefineryRecord | null, updated: RefineryRecord, job: IngestionJob,
    action: AuditAction, createProof?: AuthorisationWriteProof) {
    const access = await this.deps.ingestion.access(actor, updated.session.workspaceId, job, true);
    const proof = this.combine(access.proof, createProof);
    const audit = this.deps.audit.createEvent({ organisationId: actor.organisationId, workspaceId: updated.session.workspaceId,
      actorId: actor.principalId, action, resourceType: "refinement-session", resourceId: updated.session.id,
      outcome: "success", requestId: actor.requestId });
    const result = await this.deps.transactions.saveRefinery(previous, updated, job, access.source, access.snapshots, audit, proof, this.deps.clock);
    if (result !== (previous ? "updated" : "created")) throw new PlatformConflictError("Refinement session or access changed");
    return updated;
  }

  private combine(first: AuthorisationWriteProof, second?: AuthorisationWriteProof): AuthorisationWriteProof {
    if (!second) return first;
    if (first.revision !== second.revision) throw new AuthorisationStateChangedError();
    const deadlines = [first.validUntil, second.validUntil].filter((value): value is number => value !== null);
    return { revision: first.revision, evaluatedAt: Math.max(first.evaluatedAt, second.evaluatedAt),
      validUntil: deadlines.length ? Math.min(...deadlines) : null };
  }

  private async record(workspaceId: string, id: string) {
    const record = await this.deps.reader.find(workspaceId, id);
    if (!record) throw new PlatformNotFoundError("Refinement session not found");
    return record;
  }

  private version(record: RefineryRecord, expected: number) {
    if (record.version !== expected) throw new PlatformConflictError("Refinement session changed; reload");
  }
}
