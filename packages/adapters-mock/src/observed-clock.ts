import type { Clock } from "@agentcontext/ports";

/** Invalid samples fail the current observation without erasing the last valid time. */
export function observedClock(source: Clock): Clock {
  let latest = Number.NEGATIVE_INFINITY;
  return {
    now() {
      const sample = source.now().getTime();
      if (!Number.isFinite(sample)) return new Date(NaN);
      latest = Math.max(latest, sample);
      return new Date(latest);
    }
  };
}
