import type { ModelExposure, ModelUsage, ModelUsageTotal } from "@agentcontext/domain";

export interface RemainingModelBudget {
  tokens: number;
  cost: number;
}

export function outputAllowance(ceiling: number, budget: RemainingModelBudget, exposure: ModelExposure): number | null {
  let allowed = Math.min(ceiling, budget.tokens - exposure.maxInputTokens);
  if (Number.isFinite(budget.cost)) {
    const { maxBaseCostUsdMicros: base, maxOutputTokenCostUsdMicros: unit } = exposure;
    if (base === undefined || unit === undefined) return null;
    if (base > budget.cost) return 0;
    if (unit > 0) allowed = Math.min(allowed, Math.floor((budget.cost - base) / unit));
  }
  return allowed;
}

const optionalUsageFields = ["cachedInputTokens", "reasoningTokens", "costUsdMicros"] as const;
const usageFields = ["inputTokens", "outputTokens", "totalTokens", ...optionalUsageFields] as const;

export function sumUsage(entries: readonly ModelUsage[], complete: boolean):
  { kind: "ok"; usage?: ModelUsageTotal } | { kind: "overflow" } {
  const first = entries[0];
  if (!first) return { kind: "ok" };
  const totals = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, costUsdMicros: 0 };
  const missing = new Set<(typeof usageFields)[number]>();
  for (const entry of entries) {
    for (const field of usageFields) {
      const amount = entry[field];
      if (amount === undefined) {
        missing.add(field);
        continue;
      }
      // Attempt usage is validated as non-negative safe integers before aggregation.
      if (amount > Number.MAX_SAFE_INTEGER - totals[field]) return { kind: "overflow" };
      totals[field] += amount;
    }
  }
  const optional = (field: (typeof optionalUsageFields)[number]) =>
    complete && !missing.has(field) ? totals[field] : undefined;
  return {
    kind: "ok",
    usage: {
      ...totals,
      cachedInputTokens: optional("cachedInputTokens"),
      reasoningTokens: optional("reasoningTokens"),
      costUsdMicros: optional("costUsdMicros"),
      provenance: entries.every((entry) => entry.provenance === first.provenance) ? first.provenance : "mixed"
    }
  };
}
