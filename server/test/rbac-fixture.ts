import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { RedisService } from '../src/infra/redis/redis.service';
// Never let Prisma or ConfigModule resolve a fallback from .env.
function databaseUrl(): string {
  const {
    DATABASE_URL: url,
    RBAC_TEST_DATABASE_URL: d,
    RBAC_SUITE_DATABASE_URL: s,
    RBAC_MIGRATION_DATABASE_URL: deploy,
  } = process.env;
  if (
    !url ||
    (url !== d && url !== s) ||
    url === deploy ||
    (d && s && new URL(d).pathname === new URL(s).pathname)
  ) {
    throw new Error('rbac-db 只允许显式指定且相互独立的 D 或 S 测试库');
  }
  const target = new URL(url);
  if (
    !target.username ||
    !target.hostname ||
    target.pathname.length < 2 ||
    !['postgresql:', 'postgres:'].includes(target.protocol)
  )
    throw new Error('需要完整测试库地址');
  return url;
}

const url = databaseUrl();
for (const key of ['REDIS_HOST', 'REDIS_PORT', 'REDIS_DB', 'REDIS_KEY_PREFIX', 'REDIS_PASSWORD']) {
  if (process.env[key] === undefined || (key !== 'REDIS_PASSWORD' && !process.env[key]))
    throw new Error('rbac-db 需要显式隔离 Redis 配置');
}
export const raw = new PrismaClient({ datasourceUrl: url });
export const config = new ConfigService({
  database: { url },
  redis: {
    host: process.env.REDIS_HOST,
    port: Number(process.env.REDIS_PORT),
    db: Number(process.env.REDIS_DB),
    password: process.env.REDIS_PASSWORD || undefined,
    keyPrefix: process.env.REDIS_KEY_PREFIX,
  },
});
export const redis = new RedisService(config);
export const db = new PrismaService(config, redis);
beforeAll(async () => {
  const [info] = await raw.$queryRaw<{ db: string; username: string; restricted: boolean }[]>`
    SELECT current_database() AS db, current_user AS username,
      NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolbypassrls
      AND NOT pg_has_role(current_user,'store_seed_owner','MEMBER')
      AND NOT has_table_privilege('tenant_authz','TRUNCATE')
      AND NOT has_schema_privilege('public','CREATE') AS restricted
    FROM pg_roles WHERE rolname=current_user`;
  expect(info).toEqual({
    db: decodeURIComponent(new URL(url).pathname.slice(1)),
    username: decodeURIComponent(new URL(url).username),
    restricted: true,
  });
  await redis.onModuleInit();
  await db.onModuleInit();
});
afterAll(async () => {
  await Promise.all([db.onModuleDestroy(), raw.$disconnect(), redis.onModuleDestroy()]);
});
