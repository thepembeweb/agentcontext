import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  server: {
    proxy: {
      "/api": "http://127.0.0.1:3001"
    }
  },
  define: {
    "import.meta.env.VITE_RUNTIME_MODE": JSON.stringify(mode === "simulated" ? "simulated" : "mock")
  }
}));
