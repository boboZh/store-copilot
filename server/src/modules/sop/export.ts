import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OSS from 'ali-oss';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { uuid } from '../organization/inputs';
import { AuthorizationService } from '../permissions/store-access.service';
import { pdf, spreadsheet, summary } from './documents';
import { revisionConflict } from '../memos/report-work';
import { sopScope } from './scope';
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
      return key;
    } catch {
      throw new ServiceUnavailableException('导出文件暂不可用，请稍后重试');
    }
  }
}

export type ExportResource = { ids: string[]; revisions: string[] };
export interface ExportProxy {
  publish(
    key: string,
    resource: ExportResource,
  ): Promise<{ download_url: string; expires_at: string }>;
}
@Injectable()
export class SopExports {
  private proxy?: ExportProxy;
  constructor(
    private readonly db: PrismaService,
    private readonly auth: AuthorizationService,
    private readonly files: SopFiles,
  ) {}
  register(proxy: ExportProxy) {
    this.proxy = proxy;
  }
  private read(ids: string[], expected?: string[]) {
    return this.db.$transaction(
      async () => {
        const scope = await sopScope(this.db, this.auth, 'sop.export');
        const rows = await authorizedRows(this.db, scope, ids);
        const revisions = rows.map((r) => r.revision.toString());
        if (
          expected &&
          (expected.length !== ids.length || revisions.some((r, i) => expected[i] !== r))
        )
          revisionConflict('建议已变更，请重新导出');
        return { items: await presentSuggestions(this.db, rows, scope), revisions };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
  async authorize({ ids, revisions }: ExportResource) {
    await this.read(ids, revisions);
  }
  async export(input: z.output<typeof exportInput>) {
    const ids = input.action_ids;
    const { items, revisions } = await this.read(ids);
    if (input.format === 'TEXT') return { text: summary(items) };
    if (!this.proxy) throw new ServiceUnavailableException('文件读取服务暂不可用');
    const data = await (input.format === 'PDF' ? pdf(items) : spreadsheet(items));
    const key = await this.files.upload(data, input.format);
    const resource = { ids, revisions };
    await this.authorize(resource);
    return this.proxy.publish(key, resource);
  }
}
