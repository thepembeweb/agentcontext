import { ModelSearchQueryDto } from "./model-gateway";
import { TimestampDto } from "./timestamp";
import { GuardedQuestionDto } from "./execution-input";
import { z } from "zod";
import { awsSetupRegions, inspectText, lambdaMetrics, lambdaResourcePattern, lambdaStatistics } from "@agentcontext/domain";
import { KnowledgeCitationDto } from "./knowledge-resources";
import { LambdaCoverageDto, LambdaPointDto, LambdaResourceDto, LambdaWindowDto } from "./lambda-tools";
import { ToolInvocationResultLinkDto } from "./execution-recovery";
import { VersionedReferenceDto } from "./agent-composition";

export const InvestigationInputDto = z.object({
  question: GuardedQuestionDto,
  resource: z.union([z.string().regex(/^[\w-]{1,64}$/u), z.string().regex(lambdaResourcePattern)]).optional(),
  region: z.enum(awsSetupRegions).optional(), incident: LambdaWindowDto.optional(), baseline: LambdaWindowDto.optional()
}).strict();
const plainTaskText = (text: string) => inspectText(text) === "allow" && !/https?:\/\/|javascript:|```|<script\b/iu.test(text);
export const TaskInstructionsDto = z.string().trim().min(1).max(2400).refine(plainTaskText, "Expected plain task instructions");
export const TaskInvestigationInputDto = InvestigationInputDto.pick({ question: true }).extend({
  question: GuardedQuestionDto.refine(plainTaskText, "Expected a plain task question"),
  taskInstructions: TaskInstructionsDto
});
export const ProtectedInvestigationInputDto = z.union([InvestigationInputDto, TaskInvestigationInputDto]);
export const PublishedSearchInputDto = z.object({ query: ModelSearchQueryDto }).strict();
export const PublishedSearchOutputDto = z.object({
  citations: z.array(KnowledgeCitationDto.extend({
    excerpt: z.string().min(1).max(1200)
  })).max(3)
}).strict();
export const InvestigationDecisionDto = z.object({ action: z.literal("synthesize") }).strict();
const text = z.string().min(1).max(1400);
const evidenceId = z.string().min(1).max(128);
const refs = z.array(evidenceId).min(1).max(8);
const finding = z.object({ text, evidence: refs }).strict();
const evidence = ToolInvocationResultLinkDto.extend({
  id: evidenceId, tool: VersionedReferenceDto, resultRef: z.string().max(160),
  resource: LambdaResourceDto.nullable(), window: LambdaWindowDto.nullable(), dataset: z.string().max(80).nullable()
}).strict();
const chart = z.object({
  id: z.string().min(1).max(320), type: z.literal("line"), resource: LambdaResourceDto, title: text,
  metric: z.enum(lambdaMetrics), statistic: z.enum(lambdaStatistics), unit: z.enum(["Count", "Milliseconds"]),
  window: LambdaWindowDto, periodSeconds: z.union([z.literal(60), z.literal(300), z.literal(900)]),
  points: z.array(LambdaPointDto).min(1).max(24), coverage: LambdaCoverageDto, evidence: refs
}).strict();
export const InvestigationReportDto = z.object({
  kind: z.literal("lambda-investigation"), mode: z.enum(["simulated-graph", "browser-replay"]), version: z.literal(1), synthetic: z.literal(true),
  id: z.string().max(160), executionId: evidenceId, observedAt: TimestampDto,
  question: InvestigationInputDto.shape.question, objective: z.enum(["duration", "errors", "throttling", "configuration", "telemetry", "knowledge", "unsupported"]),
  status: z.enum(["observed", "partial", "insufficient", "clarification"]), summary: text,
  resources: z.array(LambdaResourceDto).max(8), incident: LambdaWindowDto.nullable(), baseline: LambdaWindowDto.nullable(),
  observations: z.array(finding).max(32), hypotheses: z.array(finding).max(8),
  comparisons: z.array(z.object({
    metric: z.literal("Duration"), statistic: z.literal("p95"), unit: z.literal("Milliseconds"),
    baseline: z.number().finite(), incident: z.number().finite(), change: z.number().finite(), percentChange: z.number().finite().nullable(), evidence: refs
  }).strict()).max(8),
  evidenceGaps: z.array(text).max(32), recommendations: z.array(text).max(8), evidence: z.array(evidence).max(16),
  citations: z.array(z.object({ evidence: evidenceId, citation: PublishedSearchOutputDto.shape.citations.element }).strict()).max(3),
  charts: z.array(chart).max(12)
}).strict();
export type InvestigationInput = z.infer<typeof InvestigationInputDto>;
export type InvestigationReport = z.infer<typeof InvestigationReportDto>;
