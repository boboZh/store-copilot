export const appConfig = {
  appName: import.meta.env.VITE_APP_NAME || '门店智能协同',
  apiBaseUrl: (import.meta.env.VITE_API_BASE_URL || 'http://127.0.0.1:3000/api/v1').replace(
    /\/+$/,
    '',
  ),
  iamBaseUrl: (import.meta.env.VITE_IAM_BASE_URL || 'http://127.0.0.1:9000/api').replace(
    /\/+$/,
    '',
  ),
  clientId: 'store-copilot-mini',
  voicePocUrl: import.meta.env.DEV ? import.meta.env.VITE_VOICE_POC_WS_URL || '' : '',
  voicePocToken: import.meta.env.DEV ? import.meta.env.VITE_VOICE_POC_TOKEN || '' : '',
  requestTimeout: Number(import.meta.env.VITE_REQUEST_TIMEOUT || 15000),
} as const;
