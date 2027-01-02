import { z } from 'zod';

const booleanFromEnv = z.union([z.boolean(), z.string()]).transform((val) => {
  if (typeof val === 'boolean') return val;
  return val.toLowerCase() === 'true' || val === '1';
});

export const clientId = z.string().regex(/^cli_[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/);
export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_NAME: z.string().min(1).default('store-copilot-server'),
  APP_HOST: z.string().min(1).default('0.0.0.0'),
  APP_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  PUBLIC_API_BASE_URL: z
    .string()
    .url()
    .refine((value) => {
      const url = new URL(value);
      return (
        url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
      );
    })
    .optional(),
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
  ENABLE_AI_WORKER: booleanFromEnv.default(true),
  ENABLE_NOTIFICATION_WORKER: booleanFromEnv.default(true),
  AI_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(3),
  NOTIFICATION_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),
  NOTIFICATION_VERIFY_QPS: z.coerce.number().int().positive().default(1),
  WECHAT_SEND_ENABLED: booleanFromEnv.default(false),
  WECHAT_SEND_ENABLED_AT: z.string().default(''),
  WECHAT_APP_ID: z.string().default(''),
  WECHAT_ENV: z.enum(['developer', 'trial', 'formal', '']).default(''),
  WECHAT_SUBSCRIPTION_TEMPLATES: z.string().default('[]'),
  WECHAT_TOKEN_TIMEOUT_MS: z.coerce.number().int().min(1).max(30000).default(3000),
  WECHAT_RECIPIENT_TIMEOUT_MS: z.coerce.number().int().min(1).max(30000).default(3000),
  WECHAT_SEND_TIMEOUT_MS: z.coerce.number().int().min(1).max(30000).default(5000),
  WECHAT_SEND_QPS: z.coerce.number().int().min(1).max(20).default(5),

  OSS_BUCKET: z
    .string()
    .regex(/^(?:[a-z0-9][a-z0-9-]{1,61}[a-z0-9])?$/)
    .default(''),
  OSS_REGION: z
    .string()
    .regex(/^(?:oss-[a-z0-9]+(?:-[a-z0-9]+)*)?$/)
    .default(''),
  OSS_ACCESS_KEY_ID: z.string().trim().default(''),
  OSS_ACCESS_KEY_SECRET: z.string().trim().default(''),
  OSS_READ_TTL_SECONDS: z.coerce.number().int().min(900).max(1800).default(1200),
  IAM_MEMBER_FIXTURES: z.string().default('[]'),
  IAM_SERVICE_ID: z.literal('store-api').default('store-api'),
  IAM_MEMBERS_URL: z.union([z.string().url().startsWith('https://'), z.literal('')]).default(''),
  IAM_MEMBERS_CERT: z.string().default(''),
  IAM_MEMBERS_KEY: z.string().default(''),
  IAM_MEMBERS_CA: z.string().default(''),
  IAM_ISSUER: z
    .string()
    .refine((value) => {
      if (!value) return true;
      if (!URL.canParse(value) || /[?#]/.test(value)) return false;
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
    })
    .default(''),
  IAM_PRODUCT_CODE: z
    .string()
    .regex(/^(?:[A-Z][A-Z0-9_]{0,31})?$/)
    .refine((value) => value !== 'IAM_ADMIN')
    .default(''),
  IAM_JWKS_URL: z.union([z.string().url(), z.literal('')]).default(''),
  IAM_MINI_CLIENT_ID: clientId.or(z.literal('')).default(''),
  IAM_REDIS_URL: z
    .string()
    .refine((value) => !value || /^rediss?:\/\//.test(value))
    .default(''),
  IAM_TIMEOUT_MS: z.coerce.number().int().min(1).max(30000).default(3000),
  IAM_TEST_PHONE_FIXTURES: z.string().default('[]'),
  IAM_TEST_PHONE_ENABLED: booleanFromEnv.default(false),
  BFF_ORIGIN: z
    .string()
    .url()
    .refine((value) => new URL(value).origin === value)
    .default('http://localhost:2001'),
  BFF_CLIENT_ID: clientId.or(z.literal('')).default(''),
  BFF_CLIENT_SECRET: z.string().default(''),
  BFF_SCOPE: z.literal('openid').default('openid'),
  BFF_ME_URL: z.union([z.string().url(), z.literal('')]).default(''),
  BASE_PLATFORM_MODE: z.enum(['mock', 'http']).default('mock'),
  BASE_PLATFORM_URL: z.string().default('http://127.0.0.1:4000'),
  VOICE_POC_ENABLED: booleanFromEnv.default(false),
  VOICE_POC_TOKEN: z.string().default(''),
  ASR_TENANT_VOCABULARIES: z.string().default('{}'),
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
  TEXT_PREFERRED: z.enum(['primary', 'backup']).default('primary'),
  TEXT_MODEL_MAJOR: z.string().trim().optional(),
  TEXT_MODEL_FALLBACK_1: z.string().trim().optional(),
  TEXT_MODEL_FALLBACK: z.string().trim().optional(),
  TEXT_BASE_URL: z.string().trim().optional(),
  TEXT_API_KEY: z.string().trim().optional(),
  TEXT_BACKUP_BASE_URL: z.string().trim().optional(),
  TEXT_BACKUP_API_KEY: z.string().trim().optional(),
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
  const env = parsed.data;
  // 本地 HTTPS 网关同时代理 BFF 和小程序 API。文件引用必须与小程序的业务地址一致。
  if (
    env.NODE_ENV === 'development' &&
    !env.PUBLIC_API_BASE_URL &&
    env.BFF_ORIGIN.startsWith('https://')
  ) {
    const prefix = env.API_PREFIX.replace(/^\/+|\/+$/g, '');
    env.PUBLIC_API_BASE_URL = envSchema.shape.PUBLIC_API_BASE_URL.parse(
      prefix ? env.BFF_ORIGIN + '/' + prefix : env.BFF_ORIGIN,
    );
  }
  if (
    env.IAM_TEST_PHONE_ENABLED &&
    (env.NODE_ENV === 'production' || env.BASE_PLATFORM_MODE !== 'mock')
  ) {
    throw new Error('Test phone login requires non-production mock mode');
  }
  if (
    env.NODE_ENV === 'production' &&
    (env.IAM_JWKS_URL || env.BFF_CLIENT_SECRET || env.BASE_PLATFORM_MODE === 'http')
  ) {
    if (
      env.BASE_PLATFORM_MODE !== 'http' ||
      !env.IAM_PRODUCT_CODE ||
      !env.IAM_MEMBERS_URL ||
      !env.IAM_MEMBERS_CERT ||
      !env.IAM_MEMBERS_KEY ||
      !env.IAM_REDIS_URL ||
      !env.IAM_MINI_CLIENT_ID ||
      !env.BFF_CLIENT_ID ||
      env.IAM_MINI_CLIENT_ID === env.BFF_CLIENT_ID ||
      env.IAM_JWKS_URL !== env.IAM_ISSUER + '/.well-known/jwks.json' ||
      env.BASE_PLATFORM_URL !== env.IAM_ISSUER ||
      ![env.IAM_JWKS_URL, env.IAM_ISSUER, env.BASE_PLATFORM_URL].every((url) =>
        url.startsWith('https://'),
      )
    ) {
      throw new Error('Production IAM requires HTTPS, HTTP mode, product and service credentials');
    }
  }
  if (env.NODE_ENV === 'production' && env.BFF_CLIENT_SECRET) {
    for (const url of [
      env.BFF_ORIGIN,
      env.BASE_PLATFORM_URL,
      env.IAM_ISSUER,
      env.IAM_JWKS_URL,
      ...(env.BFF_ME_URL ? [env.BFF_ME_URL] : []),
    ]) {
      if (!url.startsWith('https://')) throw new Error('Production BFF endpoints require HTTPS');
    }
  }
  return env;
}

// 对照应用只允许连接旧环境，启动容器前即检查，禁止自动回退。
export function legacyEnv(raw: Record<string, unknown>) {
  const env = validateEnv(raw);
  if (
    env.API_PREFIX === 'api/v2' ||
    decodeURIComponent(new URL(env.DATABASE_URL).pathname).startsWith('/store_v2_') ||
    env.REDIS_KEY_PREFIX.startsWith('store_v2:')
  )
    throw new Error('旧应用不能连接 V2 隔离环境');
  return env;
}

// The executable selects the identity. Never fall back to the API key in a worker.
export function validateWorkerEnv(raw: Record<string, unknown>) {
  const env = envSchema.parse({
    ...raw,
    IAM_MEMBERS_CERT: raw.IAM_WORKER_CERT ?? '',
    IAM_MEMBERS_KEY: raw.IAM_WORKER_KEY ?? '',
  });
  if (
    (env.BASE_PLATFORM_MODE === 'http' || env.NODE_ENV === 'production') &&
    (env.BASE_PLATFORM_MODE !== 'http' ||
      !env.IAM_MEMBERS_URL ||
      !env.IAM_MEMBERS_CERT ||
      !env.IAM_MEMBERS_KEY ||
      raw.IAM_MEMBERS_CERT === env.IAM_MEMBERS_CERT ||
      raw.IAM_MEMBERS_KEY === env.IAM_MEMBERS_KEY)
  )
    throw new Error('后台必须独立装配 store-worker 证书与私钥');
  return { ...env, IAM_SERVICE_ID: 'store-worker' as const };
}
