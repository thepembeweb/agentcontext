import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { artifactIdPattern, artifactKinds, artifactLimits, fitsUtf8, reportExportBytes, reportFilename, reportFiles, reportFormats, scoutLimits, type Artifact, type ArtifactSource, type ArtifactVersion, type ReportDownload } from "@agentcontext/domain";
import { TriggerIdDto as id, TriggerRevisionDto } from "./trigger";
import { VersionedReferenceDto } from "./agent-composition";
import { ConnectorGrantTargetDto } from "./connector-governance";
import { BackgroundTaskExecutionDto } from "./execution";
import { InvestigationReportDto } from "./investigation";
import { LambdaReportDto } from "./scout";
import { KnowledgeCitationDto } from "./knowledge-resources";

const positive = TriggerRevisionDto.shape.expectedRevision;
const time = TimestampDto;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const kind = z.enum(artifactKinds);
export const ArtifactSourceDto = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("lambda-investigation"), executionId: id }).strict(),
  z.object({ kind: z.literal("lambda-scout-summary"), triggerId: id, scoutId: id, scoutVersion: positive,
    cadence: LambdaReportDto.shape.cadence, start: time, end: time }).strict()
]) satisfies z.ZodType<ArtifactSource>;
export const ArtifactCaptureDto = z.object({ source: ArtifactSourceDto, idempotencyKey: id, generation: positive }).strict();
export const ArtifactDto = z.object({ id, organisationId: id, workspaceId: id, generation: positive, ownerId: id,
  kind, title: z.string().min(1).max(100), latestVersion: positive, revision: positive, status: z.enum(["active","archived"]),
  latestEligibleCapture: time, latestEligibleMode: InvestigationReportDto.shape.mode,
  createdAt: time, updatedAt: time }).strict() satisfies z.ZodType<Artifact>;
export const ArtifactVersionDto = z.object({ artifactId: id, version: positive, parentVersion: positive.nullable(),
  createdAt: time, createdBy: id, schema: kind, schemaVersion: z.literal(1), digest, size: positive.max(artifactLimits.contentBytes),
  mode: InvestigationReportDto.shape.mode, completeness: z.enum(["observed","partial","insufficient","clarification","complete"])
}).strict() satisfies z.ZodType<ArtifactVersion>;
const profile = { principalId: id, agentProfileId: id, agentProfileVersionId: id, graph: VersionedReferenceDto, compositionDigest: digest };
const authority = z.object({ invocationId: digest, connectorId: id, credentialVersion: positive,
  delegationIds: z.array(id).max(32), consentIds: z.array(id).max(32) }).strict();
const pointer = KnowledgeCitationDto.pick({ workspaceId: true, collectionId: true, documentId: true, revisionId: true, chunkId: true });
export const InvestigationProvenanceDto = z.object({ ...profile, source: ArtifactSourceDto.options[0],
  background: BackgroundTaskExecutionDto.optional(),
  evidence: z.array(InvestigationReportDto.shape.evidence.element.pick({ id: true, invocationId: true, attemptId: true, resultRef: true })).max(16),
  authorities: z.array(authority).max(64), citations: z.array(pointer).max(3) }).strict()
  .transform(({ background,...provenance }) => background ? { ...provenance,background } : provenance);
export const ScoutProvenanceDto = z.object({ ...profile, source: ArtifactSourceDto.options[1], triggerVersion: positive,
  reportId: LambdaReportDto.shape.id, bindings: z.array(ConnectorGrantTargetDto.extend({ connectorId: id, consentId: id,
    credentialVersion: positive, delegationId: id.nullable() })).min(1).max(32), occurrenceIds: z.array(id).max(256), observations: z.array(z.object({
    id: digest, executionId: id, occurrenceId: id, refs: z.array(z.string().max(160)).max(scoutLimits.references)
  }).strict()).max(scoutLimits.observations), episodeIds: z.array(id).max(scoutLimits.observations),
  investigations: LambdaReportDto.shape.investigations }).strict();
export const ArtifactExactDto = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("lambda-investigation"), version: ArtifactVersionDto, provenance: InvestigationProvenanceDto, content: InvestigationReportDto }).strict(),
  z.object({ kind: z.literal("lambda-scout-summary"), version: ArtifactVersionDto, provenance: ScoutProvenanceDto, content: LambdaReportDto }).strict()
]);
export const ArtifactReceiptDto = z.object({ artifactId: id, version: positive }).strict();
export const ArtifactIdDto = z.string().regex(artifactIdPattern);
export const ReportExportRequestDto = z.object({ format: z.enum(reportFormats), generation: positive }).strict();
export const ReportDownloadDto = z.object({
  artifactId: ArtifactIdDto, version: positive.max(artifactLimits.versions), format: ReportExportRequestDto.shape.format,
  schemaVersion: z.literal(1), digest, filename: z.string().max(96),
  mime: z.enum([reportFiles.json.mime, reportFiles.markdown.mime, reportFiles.csv.mime]),
  text: z.string().min(1).max(reportExportBytes).refine(s => fitsUtf8(s, reportExportBytes))
}).strict().refine(d => d.filename === reportFilename(d.artifactId, d.version, d.format) &&
  d.mime === reportFiles[d.format].mime, "Invalid download descriptor") satisfies z.ZodType<ReportDownload>;
export type ArtifactExact = z.infer<typeof ArtifactExactDto>;
