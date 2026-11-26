import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";

const runtimeMode = import.meta.env.VITE_RUNTIME_MODE === "simulated" ? "simulated" : "mock";

async function bootstrap() {
  if (runtimeMode === "mock") {
    const { setupWorker } = await import("msw/browser");
    const { mockHandlers } = await import("@agentcontext/mock-handlers");
    await setupWorker(...mockHandlers).start({ onUnhandledRequest: "error" });
  }

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App runtimeMode={runtimeMode} />
    </StrictMode>
  );
}

void bootstrap();
