import { registerAs } from '@nestjs/config';

export const databaseConfig = registerAs('database', () => ({
  url:
    process.env.DATABASE_URL ??
    'postgresql://store_copilot:store_copilot_dev@127.0.0.1:5432/store_copilot?schema=public',
  connectOnBoot:
    process.env.DB_CONNECT_ON_BOOT === undefined
      ? true
      : process.env.DB_CONNECT_ON_BOOT === 'true' || process.env.DB_CONNECT_ON_BOOT === '1',
}));
