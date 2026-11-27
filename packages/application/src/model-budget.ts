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

export function sumUsage(entries: readonly ModelUsage[], complete: boolean): ModelUsageTotal | undefined {
  const first = entries[0];
  if (!first) return undefined;
  const sum = (field: "inputTokens" | "outputTokens" | "totalTokens") =>
    entries.reduce((total, entry) => total + entry[field], 0);
  const optional = (field: "cachedInputTokens" | "reasoningTokens" | "costUsdMicros") => {
    if (!complete) return undefined;
    let total = 0;
    for (const entry of entries) {
      if (entry[field] === undefined) return undefined;
      total += entry[field];
    }
    return total;
  };
  return {
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    totalTokens: sum("totalTokens"),
    cachedInputTokens: optional("cachedInputTokens"),
    reasoningTokens: optional("reasoningTokens"),
    costUsdMicros: optional("costUsdMicros"),
    provenance: entries.every((entry) => entry.provenance === first.provenance) ? first.provenance : "mixed"
  };
}
