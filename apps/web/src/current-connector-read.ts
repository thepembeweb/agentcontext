import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";

export const protectedReadAgeMs = 2000;
export const protectedPollMs = 800;

export function useCurrentRead<T>(key: string[], enabled: boolean, read: (signal: AbortSignal) => Promise<T>) {
  const instance = useId();
  const cache = useQueryClient();
  const queryKey = [...key, instance];
  const query = useQuery({ queryKey, enabled, gcTime: 0, retry: false, refetchInterval: protectedPollMs, refetchIntervalInBackground: true,
    queryFn: async ({ signal }) => {
      const deadline = performance.now() + protectedReadAgeMs;
      const value = await read(signal);
      if (signal.aborted || performance.now() >= deadline) throw new Error("Access must be refreshed.");
      return { value, deadline };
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
  return { ...query, isCurrent, data: isCurrent() ? query.data?.value : undefined };
}

export const useCurrentConnectorRead = useCurrentRead;
