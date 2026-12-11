import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { authoringFields, authoringLimits } from "@agentcontext/domain";
import { VersionedReferenceDto } from "./agent-composition";
import { SkillProposalDto } from "./agent-management";
export { authoringLimits };

const field = z.enum(authoringFields);
const text = z.string().trim().min(1).max(1200);
const id = VersionedReferenceDto.shape.id;
const revision = z.number().int().nonnegative().safe();
const generation = z.number().int().positive().safe();
const facts = z
  .object({ objective: text, decision: text, window: text, evidence: text, exceptions: text, output: text })
  .partial()
  .strict();
const content = SkillProposalDto.pick({ name: true, description: true, instructions: true })
  .extend({ instructions: z.string().trim().min(1).max(8000) })
  .strict();
const assessment = z
  .object({
    proposed: facts,
    question: z.object({ field, text, suggestion: text.nullable() }).strict().nullable(),
    issue: text.nullable()
  })
  .strict();
export const AuthoringReplyDto = z.discriminatedUnion("kind", [
  assessment.extend({ kind: z.literal("assessment") }),
  z.object({ kind: z.literal("draft"), content, tools: z.array(VersionedReferenceDto).max(16) }).strict()
]);
export const AuthoringStartDto = z
  .object({ profileId: id, versionId: id, generation, base: VersionedReferenceDto.nullable() })
  .strict();
export const AuthoringChangeDto = z
  .object({
    revision,
    command: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("answer"), field, text }).strict(),
      z.object({ kind: z.literal("applyCorrection") }).strict(),
      z.object({ kind: z.literal("abandonCorrection") }).strict(),
      z.object({ kind: z.literal("reconcile") }).strict(),
      z.object({ kind: z.literal("confirm") }).strict(),
      z.object({ kind: z.literal("generate"), replace: z.boolean() }).strict(),
      z.object({ kind: z.literal("edit"), content }).strict(),
      z.object({ kind: z.literal("validate") }).strict(),
      z.object({ kind: z.literal("publish") }).strict(),
      z.object({ kind: z.literal("discard") }).strict()
    ])
  })
  .strict();
export const AuthoringSessionDto = AuthoringStartDto.extend({
  id,
  revision,
  requirementsRevision: revision,
  draftRevision: revision.nullable(),
  draftRequirementsRevision: revision.nullable(),
  validatedDraftRevision: revision.nullable(),
  pendingCorrection: z.object({ field, text }).strict().nullable(),
  candidate: VersionedReferenceDto,
  expiresAt: TimestampDto,
  target: z.enum(["investigation", "knowledge"]),
  profileName: SkillProposalDto.shape.name,
  status: z.enum([
    "collecting",
    "review",
    "confirmed",
    "draft",
    "validated",
    "publishing",
    "unconfirmed",
    "superseded",
    "unpublished",
    "published",
    "cancelled"
  ]),
  history: z.array(z.object({ prompt: text, answer: text }).strict()).max(6),
  confirmed: facts,
  assessment,
  draft: SkillProposalDto.nullable(),
  published: VersionedReferenceDto.nullable(),
  tools: z.array(VersionedReferenceDto).max(16),
  outputSchema: VersionedReferenceDto,
  turns: revision.max(authoringLimits.turns),
  accounting: z
    .array(
      z
        .object({
          correlationId: z.string().min(1).max(160),
          attempts: revision.max(1),
          inputTokens: revision,
          outputTokens: revision,
          latencyMs: revision,
          outcome: z.string().min(1).max(80)
        })
        .strict()
    )
    .max(authoringLimits.calls),
  calls: revision.max(authoringLimits.calls),
  tokens: revision.max(authoringLimits.tokens),
  diagnostic: text.nullable()
}).strict();
export type AuthoringSessionDto = z.infer<typeof AuthoringSessionDto>;
export type AuthoringCommandDto = z.infer<typeof AuthoringChangeDto>["command"];
