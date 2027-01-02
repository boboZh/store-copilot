import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { iamId } from './infra/base-platform/wire';
import { directorySource, syncDirectory } from './infra/prisma/directory-sync';
import { envSchema } from './config/env.schema';

// 单独运行，既不启动业务服务，也不读取业务库连接作为回退。
async function main() {
  const tenant = iamId.parse(process.argv[2]);
  const url = new URL(z.string().url().parse(process.env.DIRECTORY_DATABASE_URL));
  if (
    !['postgresql:', 'postgres:'].includes(url.protocol) ||
    url.username !== 'store_directory_sync' ||
    !/^\/store_v2_[a-z0-9_]+$/.test(url.pathname)
  ) {
    throw new Error('目录同步需要独立 V2 连接');
  }
  const config = new ConfigService({
    IAM_TIMEOUT_MS: envSchema.shape.IAM_TIMEOUT_MS.parse(process.env.IAM_TIMEOUT_MS),
  });
  const db = new PrismaClient({ datasourceUrl: url.href });
  try {
    const result = await syncDirectory(db, tenant, directorySource(config));
    console.log(JSON.stringify(result));
  } finally {
    await db.$disconnect();
  }
}
main().catch(() => {
  console.error('目录同步失败，请核对隔离库、租户、专用证书与目录版本后重试。');
  process.exitCode = 1;
});
