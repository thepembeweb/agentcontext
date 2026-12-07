import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";

const runtimeMode = import.meta.env.VITE_RUNTIME_MODE === "mock" ? "mock" : import.meta.env.VITE_RUNTIME_MODE === "simulated" ? "simulated" : "live";

async function bootstrap() {
  if (runtimeMode === "mock") {
    const { setupWorker } = await import("msw/browser");
    const { createQaMockHandlers, mockHandlers } = await import("@agentcontext/mock-handlers");
    const qaProfile: unknown = import.meta.env.VITE_QA_PROFILE;
    const handlers = qaProfile === null ? mockHandlers : await createQaMockHandlers(qaProfile);
    await setupWorker(...handlers).start({ onUnhandledRequest: "error" });
  }

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App runtimeMode={runtimeMode} />
    </StrictMode>
  );
}

void bootstrap().catch(() => {
  const root = document.getElementById("root");
  if (root) root.textContent = "Application startup failed. Check the local development server and QA fixture configuration.";
});
