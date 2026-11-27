import { z } from "zod";

export const LambdaFindingsDto = z.object({
  summary: z.string().min(1),
  p95Ms: z.number().finite().nonnegative()
}).strict();

export const KnowledgeResponseDto = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("answer"), answer: z.string().min(1), citations: z.array(z.string().min(1)).min(1) }).strict(),
  z.object({ kind: z.literal("clarification"), question: z.string().min(1) }).strict()
]);

export const SyntheticMetricsOutputDto = z.object({
  synthetic: z.literal(true), p95Ms: z.number().finite().nonnegative(), minutes: z.number().int().min(1).max(60)
}).strict();

export const SyntheticMetricsEnvelopeDto = SyntheticMetricsOutputDto.extend({
  providerDiagnostic: z.string().max(1024).optional()
}).strict();

export const LambdaMetricsInputDto = z.object({
  functionName: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  minutes: z.number().int().min(1).max(60)
}).strict();
