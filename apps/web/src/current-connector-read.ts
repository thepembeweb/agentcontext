import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

export function useCurrentConnectorRead<T>(key: string[], enabled: boolean, read: () => Promise<T>) {
  const query = useQuery({ queryKey: key, enabled, gcTime: 0, retry: false, refetchInterval: 800, refetchIntervalInBackground: true,
    queryFn: async ({ signal }) => {
      const deadline = performance.now() + 2000;
      const value = await read();
      if (signal.aborted || performance.now() >= deadline) throw new Error("Connector access must be refreshed.");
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
