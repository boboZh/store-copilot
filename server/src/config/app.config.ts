import { registerAs } from '@nestjs/config';

export const appConfig = registerAs('app', () => {
  const rawOrigins = process.env.CORS_ORIGINS ?? '*';
  const corsOrigins =
    rawOrigins.trim() === '*'
      ? true
      : rawOrigins
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);

  return {
    nodeEnv: process.env.NODE_ENV ?? 'development',
    name: process.env.APP_NAME ?? 'store-copilot-server',
    host: process.env.APP_HOST ?? '0.0.0.0',
    port: Number(process.env.APP_PORT ?? 3000),
    apiPrefix: (process.env.API_PREFIX ?? 'api/v1').replace(/^\/+|\/+$/g, ''),
    timezone: process.env.TZ ?? 'Asia/Shanghai',
    logLevel: process.env.LOG_LEVEL ?? 'info',
    corsOrigins,
    swaggerEnabled:
      process.env.SWAGGER_ENABLED === undefined
        ? process.env.NODE_ENV !== 'production'
        : process.env.SWAGGER_ENABLED === 'true' || process.env.SWAGGER_ENABLED === '1',
    basePlatformMode: process.env.BASE_PLATFORM_MODE ?? 'mock',
    basePlatformUrl: process.env.BASE_PLATFORM_URL ?? 'http://127.0.0.1:4000',
    aiServiceUrl: process.env.AI_SERVICE_URL ?? 'http://127.0.0.1:8000',
  };
});
