import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { decodeCursor, encodeCursor, memberQuery, parse, uuid } from '../organization/inputs';

const member = z.object({
  account_id: uuid,
  display_name: z.string().trim().min(1),
  member_status: z.enum(['ACTIVE', 'DISABLED', 'REMOVED']),
});
const searchResult = z.object({
  items: z.array(member.extend({ member_status: z.literal('ACTIVE') })).max(100),
  page: z.number().int().positive(),
  size: z.number().int().positive(),
  total: z.number().int().nonnegative(),
});
const fixture = member.extend({ tenant_id: uuid, phone: z.string().optional() });
const cursorPage = z.number().int().min(2).max(Number.MAX_SAFE_INTEGER);

function unavailable() {
  return new ServiceUnavailableException('成员目录暂不可用');
}

@Injectable()
export class MemberDirectory {
  private readonly fixtures?: z.output<typeof fixture>[];
  constructor(private readonly config: ConfigService) {
    if (config.get('BASE_PLATFORM_MODE') === 'mock' && config.get('NODE_ENV') !== 'production') {
      try {
        this.fixtures = z
          .array(fixture)
          .parse(JSON.parse(config.get<string>('IAM_MEMBER_FIXTURES', '[]')));
      } catch {
        throw new Error('Invalid IAM_MEMBER_FIXTURES');
      }
    }
  }

  // IAM V1 internal endpoints authenticate the service by client certificate.
  // Neither the browser bearer nor its cookies are forwarded.
  private async call(suffix: string, body?: { account_ids: string[] }): Promise<unknown> {
    const base = this.config.get<string>('IAM_MEMBERS_URL');
    const cert = this.config.get<string>('IAM_MEMBERS_CERT');
    const key = this.config.get<string>('IAM_MEMBERS_KEY');
    const ca = this.config.get<string>('IAM_MEMBERS_CA');
    if (!base?.startsWith('https://') || !cert || !key) throw unavailable();
    const path = '/internal/iam/tenants/' + requestContext.requireTenant() + '/members' + suffix;
    try {
      const [certificate, privateKey, authority] = await Promise.all([
        readFile(cert),
        readFile(key),
        ca ? readFile(ca) : undefined,
      ]);
      return await new Promise<unknown>((resolve, reject) => {
        const req = request(
          new URL(path, base),
          {
            method: body ? 'POST' : 'GET',
            cert: certificate,
            key: privateKey,
            ca: authority,
            signal: AbortSignal.timeout(this.config.getOrThrow<number>('IAM_TIMEOUT_MS')),
            headers: body ? { 'content-type': 'application/json' } : {},
          },
          (res) => {
            if (res.statusCode !== 200) {
              res.resume();
              reject(unavailable());
              return;
            }
            let data = '';
            res.setEncoding('utf8');
            res.on('error', reject);
            res.on('data', (chunk) => {
              data += chunk;
              if (data.length > 1024 * 1024) res.destroy(unavailable());
            });
            res.on('end', () => {
              try {
                resolve(JSON.parse(data));
              } catch {
                reject(unavailable());
              }
            });
          },
        );
        req.on('error', reject);
        req.end(body ? JSON.stringify(body) : undefined);
      });
    } catch {
      throw unavailable();
    }
  }

  async search(input: unknown) {
    const { keyword, limit, cursor } = parse(memberQuery, input);
    const resource =
      'members:' +
      limit +
      ':' +
      createHash('sha256')
        .update(keyword ?? '')
        .digest('base64url');
    const page = cursor ? parse(cursorPage, decodeCursor(resource, cursor)) : 1;
    let items: z.output<typeof member>[];
    let total: number;
    if (this.fixtures) {
      const tenant = requestContext.requireTenant();
      const matches = this.fixtures.filter(
        (item) =>
          item.tenant_id === tenant &&
          item.member_status === 'ACTIVE' &&
          (!keyword ||
            item.display_name.includes(keyword) ||
            item.phone === keyword ||
            (/^\d{4}$/.test(keyword) && item.phone?.endsWith(keyword))),
      );
      items = matches.slice((page - 1) * limit, page * limit);
      total = matches.length;
    } else {
      const params = new URLSearchParams({ page: String(page), size: String(limit) });
      if (keyword) params.set('keyword', keyword);
      const result = searchResult.safeParse(await this.call('?' + params));
      if (
        !result.success ||
        result.data.page !== page ||
        result.data.size !== limit ||
        result.data.items.length > limit
      )
        throw unavailable();
      ({ items, total } = result.data);
    }
    return {
      items: items.map((item) => ({ user_id: item.account_id, name: item.display_name })),
      next_cursor: page * limit < total ? encodeCursor(resource, page + 1) : null,
    };
  }

  async activeName(userId: string) {
    const tenant = requestContext.requireTenant();
    const result = this.fixtures
      ? this.fixtures.filter((row) => row.tenant_id === tenant && row.account_id === userId)
      : await this.call('/batch', { account_ids: [userId] });
    const rows = z.array(member).max(1).safeParse(result);
    if (!rows.success) throw unavailable();
    const match = rows.data[0];
    if (!match || match.account_id !== userId || match.member_status !== 'ACTIVE') {
      throw new NotFoundException('未找到当前企业的在职成员');
    }
    return match.display_name;
  }
}
