/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_IAM_BASE_URL: string;
  readonly VITE_API_BASE_URL: string;
  readonly VITE_REQUEST_TIMEOUT: string;
  readonly VITE_VOICE_POC_WS_URL: string;
  readonly VITE_VOICE_POC_TOKEN: string;
  readonly VITE_TEST_PHONE_ENABLED?: string;
  readonly VITE_APP_NAME: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>;
  export default component;
}
