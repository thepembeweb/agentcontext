import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "./App";

const runtimeMode = import.meta.env.VITE_RUNTIME_MODE === "simulated" ? "simulated" : "mock";

async function bootstrap() {
  if (runtimeMode === "mock") {
    const { setupWorker } = await import("msw/browser");
    const { mockHandlers } = await import("@agentcontext/mock-handlers");
    await setupWorker(...mockHandlers).start({ onUnhandledRequest: "error" });
  }

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 1000 },
      mutations: { retry: false }
    }
  });

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <App runtimeMode={runtimeMode} />
      </QueryClientProvider>
    </StrictMode>
  );
}

void bootstrap();
