import { registerAs } from '@nestjs/config';

export const redisConfig = registerAs('redis', () => ({
  host: process.env.REDIS_HOST ?? '127.0.0.1',
  port: Number(process.env.REDIS_PORT ?? 6379),
  password: process.env.REDIS_PASSWORD || undefined,
  db: Number(process.env.REDIS_DB ?? 0),
  keyPrefix: process.env.REDIS_KEY_PREFIX ?? 'store_copilot:',
  connectOnBoot:
    process.env.REDIS_CONNECT_ON_BOOT === undefined
      ? true
      : process.env.REDIS_CONNECT_ON_BOOT === 'true' || process.env.REDIS_CONNECT_ON_BOOT === '1',
}));
