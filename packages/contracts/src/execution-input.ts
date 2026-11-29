import { z } from "zod";
import { fitsUtf8, guardrailLimits, inspectText } from "@agentcontext/domain";

export const GuardedQuestionDto = z.string().max(guardrailLimits.questionBytes).trim().min(1).max(1200)
  .refine(text => fitsUtf8(text, guardrailLimits.questionBytes) && inspectText(text) !== "sensitive", "Invalid execution question");
