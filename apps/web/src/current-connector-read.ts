import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";

export const protectedReadAgeMs = 2000;
export const protectedPollMs = 800;

export function useCurrentRead<T>(key: string[], enabled: boolean, read: (signal: AbortSignal) => Promise<T>, {
  shared = false, maxAgeMs = protectedReadAgeMs, pollMs = protectedPollMs, pollInBackground = true, refreshOnFocus = false
} = {}) {
  const instance = useId();
  const cache = useQueryClient();
  const queryKey = shared ? key : [...key, instance];
  const query = useQuery({ queryKey, enabled, gcTime: 0, retry: false, refetchInterval: pollMs, refetchIntervalInBackground: pollInBackground,
    ...(refreshOnFocus && { refetchOnWindowFocus: "always" as const }),
    queryFn: async ({ signal }) => {
      const deadline = performance.now() + maxAgeMs;
      const timeout = new AbortController();
      const scoped = AbortSignal.any([signal, timeout.signal]);
      const timer = window.setTimeout(() => timeout.abort(), maxAgeMs);
      try {
        scoped.throwIfAborted();
        const expired = new Promise<never>((_, reject) => scoped.addEventListener("abort",
          () => reject(new Error("Access must be refreshed.")), { once: true }));
        const value = await Promise.race([read(scoped), expired]);
        if (scoped.aborted || performance.now() >= deadline) throw new Error("Access must be refreshed.");
        return { value, deadline };
      } finally {
        window.clearTimeout(timer);
        timeout.abort();
      }
    }
  });
  const [, tick] = useState(0);
  useEffect(() => {
    if (!query.data) return;
    const timer = window.setTimeout(() => tick(n => n + 1), Math.max(0, query.data.deadline - performance.now()) + 1);
    return () => window.clearTimeout(timer);
  }, [query.data]);
  const isCurrent = () => {
    const state = cache.getQueryState(queryKey);
    return enabled && !!query.data && !state?.error && state?.data === query.data && performance.now() < query.data.deadline;
  };
  // Action handlers that revalidate the operation can read a successful refresh before React renders it.
  const readLatest = () => {
    const state = cache.getQueryState<{ value: T; deadline: number }>(queryKey);
    const snapshot = state?.data;
    return enabled && state?.status === "success" && !state.isInvalidated && snapshot &&
      performance.now() < snapshot.deadline ? snapshot.value : undefined;
  };
  return { ...query, isCurrent, readLatest, lastValue: query.data?.value, data: isCurrent() ? query.data?.value : undefined };
}

export const useCurrentConnectorRead = useCurrentRead;
