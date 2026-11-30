import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";

export function useCurrentRead<T>(key: string[], enabled: boolean, read: (signal: AbortSignal) => Promise<T>) {
  const instance = useId();
  const query = useQuery({ queryKey: [...key, instance], enabled, gcTime: 0, retry: false, refetchInterval: 800, refetchIntervalInBackground: true,
    queryFn: async ({ signal }) => {
      const deadline = performance.now() + 2000;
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
  return { ...query, data: enabled && !query.error && query.data && performance.now() < query.data.deadline ? query.data.value : undefined };
}

export const useCurrentConnectorRead = useCurrentRead;
