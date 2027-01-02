const apiBaseUrl = (import.meta.env.VITE_API_BASE_URL || 'http://127.0.0.1:3000/api/v1').replace(
  /\/+$/,
  '',
);
const wsBase = apiBaseUrl.replace(/^http(s?):\/\//i, 'ws$1://');

export const appConfig = {
  appName: import.meta.env.VITE_APP_NAME || '门店智能协同',
  platformV2: import.meta.env.VITE_PLATFORM_V2 === 'true',
  platformUrl: apiBaseUrl.replace(/\/v1$/, '/v2'),
  apiBaseUrl,
  voiceUrl:
    wsBase.startsWith('wss://') || (import.meta.env.DEV && wsBase.startsWith('ws://'))
      ? wsBase + '/voice/stream'
      : '',
  iamBaseUrl: (import.meta.env.VITE_IAM_BASE_URL || 'http://127.0.0.1:9000/api').replace(
    /\/+$/,
    '',
  ),
  clientId: import.meta.env.VITE_IAM_CLIENT_ID || '',
  testPhoneEnabled: import.meta.env.DEV && import.meta.env.VITE_TEST_PHONE_ENABLED === 'true',
  voicePocUrl: import.meta.env.DEV ? import.meta.env.VITE_VOICE_POC_WS_URL || '' : '',
  voicePocToken: import.meta.env.DEV ? import.meta.env.VITE_VOICE_POC_TOKEN || '' : '',
  requestTimeout: Number(import.meta.env.VITE_REQUEST_TIMEOUT || 15000),
} as const;
