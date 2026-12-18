import { z } from 'zod';

const booleanFromEnv = z.union([z.boolean(), z.string()]).transform((val) => {
  if (typeof val === 'boolean') return val;
  return val.toLowerCase() === 'true' || val === '1';
});

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_NAME: z.string().min(1).default('store-copilot-server'),
  APP_HOST: z.string().min(1).default('0.0.0.0'),
  APP_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  API_PREFIX: z.string().default('api/v1'),
  TZ: z.string().default('Asia/Shanghai'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  CORS_ORIGINS: z.string().default('*'),
  SWAGGER_ENABLED: booleanFromEnv.default(true),

  DATABASE_URL: z
    .string()
    .min(1)
    .default(
      'postgresql://store_copilot:store_copilot_dev@127.0.0.1:5432/store_copilot?schema=public',
    ),
  DB_CONNECT_ON_BOOT: booleanFromEnv.default(true),

  REDIS_HOST: z.string().min(1).default('127.0.0.1'),
  REDIS_PORT: z.coerce.number().int().min(1).max(65535).default(6379),
  REDIS_PASSWORD: z.string().optional().default(''),
  REDIS_DB: z.coerce.number().int().min(0).max(15).default(0),
  REDIS_KEY_PREFIX: z.string().default('store_copilot:'),
  REDIS_CONNECT_ON_BOOT: booleanFromEnv.default(true),

  BASE_PLATFORM_MODE: z.enum(['mock', 'http']).default('mock'),
  BASE_PLATFORM_URL: z.string().default('http://127.0.0.1:4000'),
  VOICE_POC_ENABLED: booleanFromEnv.default(false),
  VOICE_POC_TOKEN: z.string().default(''),
  ASR_API_KEY: z.string().trim().default(''),
  ASR_MODEL_MAJOR: z.string().trim().default(''),
  ASR_MODEL_FALLBACK: z.string().trim().default(''),
  MAJOR_VOCABULARY_ID: z.string().trim().default(''),
  FALLBACK_VOCABULARY_ID: z.string().trim().default(''),
  DASHSCOPE_WS_URL: z
    .string()
    .url()
    .startsWith('wss://')
    .default('wss://dashscope.aliyuncs.com/api-ws/v1/inference'),
  AI_SERVICE_URL: z.string().default('http://127.0.0.1:8000'),
});

export type EnvConfig = z.infer<typeof envSchema>;

export function validateEnv(rawEnv: Record<string, unknown>): EnvConfig {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  return parsed.data;
}
