/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_QA_DEVUI: boolean;
  readonly VITE_QA_FIXTURE_PASSWORD: string | null;
}
