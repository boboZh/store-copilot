import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OSS from 'ali-oss';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { uuid } from '../organization/inputs';
import { StoreAccessService } from '../permissions/store-access.service';
import { pdf, spreadsheet, summary } from './documents';
import { supervisor } from './scope';
import { authorizedRows, presentSuggestions } from './suggestions';

export const exportInput = z
  .object({
    format: z.enum(['TEXT', 'XLSX', 'PDF']),
    action_ids: z
      .array(uuid)
      .nonempty()
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .strict();

// Image upload receipts are limited to original evidence. Export keys are
// server-created only and are never accepted by the image APIs.
@Injectable()
export class SopFiles {
  constructor(private readonly config: ConfigService) {}
  async upload(data: Buffer, format: 'XLSX' | 'PDF') {
    const bucket = this.config.get<string>('OSS_BUCKET');
    const region = this.config.get<string>('OSS_REGION');
    const accessKeyId = this.config.get<string>('OSS_ACCESS_KEY_ID');
    const accessKeySecret = this.config.get<string>('OSS_ACCESS_KEY_SECRET');
    if (!bucket || !region || !accessKeyId || !accessKeySecret)
      throw new ServiceUnavailableException('阿里云 OSS 私有桶未配置');
    const tenant = requestContext.requireTenant();
    const key = tenant + '/sop-exports/' + randomUUID() + '.' + format.toLowerCase();
    const mime =
      format === 'PDF'
        ? 'application/pdf'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const ttl = this.config.get<number>('OSS_READ_TTL_SECONDS', 1200);
    try {
      const client = new OSS({
        bucket,
        region,
        accessKeyId,
        accessKeySecret,
        secure: true,
        authorizationV4: true,
      });
      await client.put(key, data, {
        mime,
        headers: {
          'x-oss-forbid-overwrite': 'true',
          'x-oss-object-acl': 'private',
          'Cache-Control': 'private, no-store',
        },
      });
      const expires_at = new Date((Math.floor(Date.now() / 1000) + ttl) * 1000).toISOString();
      const download_url = await client.signatureUrlV4('GET', ttl, {}, key);
      return { download_url, expires_at };
    } catch {
      throw new ServiceUnavailableException('导出文件暂不可用，请稍后重试');
    }
  }
}

export async function exportSuggestions(
  db: PrismaService,
  access: StoreAccessService,
  files: SopFiles,
  input: z.output<typeof exportInput>,
) {
  const read = () =>
    db.$transaction(
      async () => {
        const { supervised } = await supervisor(access);
        return presentSuggestions(db, await authorizedRows(db, supervised, input.action_ids));
      },
      { isolationLevel: 'RepeatableRead' },
    );
  const rows = await read();
  if (input.format === 'TEXT') return { text: summary(rows) };
  const buffer = await (input.format === 'PDF' ? pdf(rows) : spreadsheet(rows));
  const file = await files.upload(buffer, input.format);
  // Rendering and uploading can outlive the original grants. Recheck before releasing the URL.
  await read();
  return file;
}
