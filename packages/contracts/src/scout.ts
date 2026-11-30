import { z } from "zod";
import { scoutComparators, scoutLimits, scoutRuleKinds } from "@agentcontext/domain";
import { TriggerIdDto } from "./trigger";

export const ScoutPolicyDto = z.object({
  metric: TriggerIdDto, unit: TriggerIdDto,
  lookbackMinutes: z.number().int().min(1).max(scoutLimits.lookbackMinutes),
  minSamples: z.number().int().min(1).max(scoutLimits.samples),
  baseline: z.number().finite().nullable(),
  rule: z.object({ id: TriggerIdDto, kind: z.enum(scoutRuleKinds), comparator: z.enum(scoutComparators),
    threshold: z.number().finite() }).strict()
}).strict().refine(p => p.rule.kind === "threshold" || p.rule.threshold >= 0, "Deviation thresholds must be nonnegative");
