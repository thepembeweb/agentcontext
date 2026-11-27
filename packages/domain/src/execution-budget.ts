import type { RequestedExecutionLimits } from "./agent-composition";
import type { ModelFailureCode, ModelLimits } from "./model-gateway";

export type ModelCallAllowance = Pick<ModelLimits, "maxTotalTokens" | "maxCostUsdMicros">;

export interface ModelAttemptSpend {
  readonly attempt: number;
  readonly tokens: number | null;
  readonly costUsdMicros: number | null;
}

export interface ModelCallSettlement {
  readonly failure: ModelFailureCode | null;
  readonly attempts: readonly ModelAttemptSpend[];
}

export interface ExecutionModelCall {
  readonly modelCallId: string;
  readonly allowance: ModelCallAllowance;
  readonly settlement: ModelCallSettlement | null;
}

export interface ExecutionBudgetDimension {
  readonly limit: number | null;
  readonly reserved: number | null;
  readonly consumed: number | null;
  readonly available: number | null;
  readonly unknownUsage: boolean;
  readonly overflow: boolean;
}

export interface ExecutionBudgetSnapshot {
  readonly revision: number;
  readonly tokens: ExecutionBudgetDimension;
  readonly costUsdMicros: ExecutionBudgetDimension;
  readonly usageOverflow: boolean;
}

const maximum = Number.MAX_SAFE_INTEGER;

function checkedAdd(left: number | null, right: number): number | null {
  return left === null || right > maximum - left ? null : left + right;
}

function summarise(
  calls: readonly ExecutionModelCall[], limit: number | null,
  field: keyof ModelCallAllowance, spend: "tokens" | "costUsdMicros"
): ExecutionBudgetDimension {
  let reserved: number | null = 0;
  let consumed: number | null = 0;
  let unknownUsage = false;
  for (const { allowance, settlement } of calls) {
    const amount = allowance[field] ?? 0;
    if (!settlement) {
      reserved = checkedAdd(reserved, amount);
      unknownUsage = true;
      continue;
    }
    let known: number | null = 0;
    let unknown = settlement.attempts.length === 0;
    for (const attempt of settlement.attempts) {
      const reported = attempt[spend];
      if (reported === null) unknown = true;
      else known = checkedAdd(known, reported);
    }
    consumed = known === null ? null : checkedAdd(consumed, known);
    if (!unknown) continue;
    unknownUsage = true;
    if (known !== null) reserved = checkedAdd(reserved, Math.max(0, amount - known));
  }
  const overflow = consumed === null || reserved === null || checkedAdd(consumed, reserved) === null;
  const available = consumed === null || reserved === null || overflow ? 0 :
    limit === null ? null : Math.max(0, Math.max(0, limit - consumed) - reserved);
  return { limit, reserved, consumed, available, unknownUsage, overflow };
}

export function executionBudgetSnapshot(
  limits: RequestedExecutionLimits, calls: readonly ExecutionModelCall[], revision: number
): ExecutionBudgetSnapshot {
  const tokens = summarise(calls, limits.maxTotalTokens ?? null, "maxTotalTokens", "tokens");
  const costUsdMicros = summarise(calls, limits.maxCostUsdMicros ?? null, "maxCostUsdMicros", "costUsdMicros");
  const usageOverflow = calls.some(({ settlement }) => settlement?.failure === "usage_overflow");
  if (tokens.overflow || costUsdMicros.overflow || usageOverflow) {
    return { revision, tokens: { ...tokens, available: 0 }, costUsdMicros: { ...costUsdMicros, available: 0 }, usageOverflow };
  }
  return { revision, tokens, costUsdMicros, usageOverflow };
}

export function canReserveModelCall(budget: ExecutionBudgetSnapshot, allowance: ModelCallAllowance): boolean {
  const fits = (dimension: ExecutionBudgetDimension, amount: number | undefined) => {
    if (dimension.overflow || dimension.reserved === null || dimension.consumed === null) return false;
    if (amount === undefined) return dimension.limit === null;
    if (!Number.isSafeInteger(amount) || amount < 1) return false;
    const representable = maximum - dimension.consumed - dimension.reserved;
    return amount <= Math.min(dimension.available ?? maximum, representable);
  };
  return !budget.usageOverflow &&
    fits(budget.tokens, allowance.maxTotalTokens) && fits(budget.costUsdMicros, allowance.maxCostUsdMicros);
}
