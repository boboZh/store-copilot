import { createHash } from 'node:crypto';
import {
  internalRequest,
  internalFailure,
  unavailable,
} from '../../infra/base-platform/base-platform.client';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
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
const activeIds = z
  .array(uuid)
  .min(1)
  .max(200)
  .refine((ids) => new Set(ids).size === ids.length);
const activeResult = z
  .object({
    items: z.array(member.pick({ account_id: true, display_name: true }).strict()).max(200),
  })
  .strict();
const fixture = member.extend({
  tenant_id: uuid,
  account_type: z.enum(['PERSONAL', 'PLATFORM', 'TENANT_ADMIN']).default('PERSONAL'),
  account_active: z.boolean().default(true),
  account_name: z.string().optional(),
  phone: z.string().optional(),
});
function eligible(row: z.output<typeof fixture>, tenant: string) {
  return (
    row.tenant_id === tenant &&
    row.account_type === 'PERSONAL' &&
    row.account_active &&
    row.member_status === 'ACTIVE'
  );
}

const cursorPage = z.number().int().min(2).max(Number.MAX_SAFE_INTEGER);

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

  private async call(suffix: string, body?: { account_ids: string[] }): Promise<unknown> {
    const path = '/internal/iam/tenants/' + requestContext.requireTenant() + '/members' + suffix;
    const result = await internalRequest(this.config, path, body);
    if (result.status !== 200) throw internalFailure(result, true);
    return result.data;
  }

  async search(input: unknown) {
    const { keyword: raw, limit, cursor } = parse(memberQuery, input);
    const compact = raw?.replace(/\s+/g, '');
    const numeric = compact && /^\+?\d+$/.test(compact);
    const keyword = numeric ? compact.replace(/^\+86/, '') : raw;
    if (numeric && !/^(?:\d{11}|\d{4})$/.test(keyword!))
      throw new BadRequestException('请输入完整手机号或末四位');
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
          eligible(item, tenant) &&
          (!keyword ||
            (numeric
              ? item.phone === keyword || (keyword.length === 4 && item.phone?.endsWith(keyword))
              : [item.display_name, item.account_name].some((name) =>
                  name?.toLowerCase().includes(keyword.toLowerCase()),
                ))),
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

  async activeNames(userIds: string[]): Promise<Map<string, string>> {
    const ids = parse(activeIds, userIds);
    const requested = new Set(ids);
    const tenant = requestContext.requireTenant();
    const result = this.fixtures
      ? {
          items: this.fixtures
            .filter((row) => eligible(row, tenant) && requested.has(row.account_id))
            .map(({ account_id, display_name }) => ({ account_id, display_name })),
        }
      : await this.call('/active-batch', { account_ids: ids });
    const rows = activeResult.safeParse(result);
    if (!rows.success) throw unavailable();

    const names = new Map<string, string>();
    for (const { account_id, display_name } of rows.data.items) {
      if (!requested.has(account_id) || names.has(account_id)) throw unavailable();
      names.set(account_id, display_name);
    }
    return names;
  }

  async activeName(userId: string) {
    const id = parse(uuid, userId);
    const name = (await this.activeNames([id])).get(id);
    if (!name) throw new NotFoundException('未找到当前企业的在职成员');
    return name;
  }
}
