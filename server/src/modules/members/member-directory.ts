import { parse, decodeCursor, encodeCursor, memberQuery } from '../organization/inputs';
export { parse } from '../organization/inputs';
import { createHash } from 'node:crypto';
import {
  internalRequest,
  internalFailure,
  upstreamDetails,
  unavailable,
} from '../../infra/base-platform/base-platform.client';
import { RuntimeV2, fail } from '../../infra/base-platform/runtime-v2';
import { V2Request } from '../../infra/base-platform/platform-v2';
import { BadRequestException, Injectable, ForbiddenException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import { iamId as uuid, iamVersion } from '../../infra/base-platform/wire';
import { unconfirmed } from '../permissions/authorization-errors';
import type { VerifiedMember } from '../permissions/eligibility';

const text = z.string().trim().min(1);
const member = z.object({
  membership_id: uuid,
  account_id: uuid,
  display_name: z.string().trim().min(1),
  member_status: z.enum(['ACTIVE', 'DISABLED', 'REMOVED']),
});
const searchResult = z
  .object({
    items: z
      .array(
        member
          .extend({ member_status: z.literal('ACTIVE'), phone_masked: text.nullable() })
          .strict(),
      )
      .max(100),
    page: z.number().int().positive(),
    size: z.number().int().positive(),
    total: z.number().int().safe().nonnegative(),
  })
  .strict();
const activeIds = z
  .array(uuid)
  .min(1)
  .max(200)
  .refine((ids) => new Set(ids).size === ids.length);
const verified = member
  .omit({ member_status: true })
  .extend({
    membership_status: z.enum(['ACTIVE', 'DISABLED', 'REMOVED']),
    account_status: z.enum(['ACTIVE', 'DISABLED']),
    membership_version: iamVersion,
    product_admin: z.boolean(),
    admin_version: iamVersion,
  })
  .strict()
  .refine(
    (row) =>
      !row.product_admin ||
      (row.membership_status === 'ACTIVE' &&
        row.account_status === 'ACTIVE' &&
        row.admin_version >= 2),
  );
const unknownMember = z
  .object({ membership_id: uuid, membership_status: z.literal('UNKNOWN') })
  .strict();
const resultSchema = z
  .object({
    items: z
      .array(z.union([verified, unknownMember]))
      .min(1)
      .max(200),
  })
  .strict();

// Keep the public 503 unchanged. Only a complete, well-formed C04 response can
// identify individual unknown recipients for an independent notification retry.
export class UnknownMemberships extends BusinessException {
  readonly #ids: Set<string>;

  constructor(ids: string[]) {
    super(ErrorCode.EXTERNAL_SERVICE_ERROR, '无法确认成员关系，请重试', 503, {
      reason: 'MEMBERSHIP_UNCONFIRMED',
    });
    this.#ids = new Set(ids);
  }

  includes(id: string) {
    return this.#ids.has(id);
  }
}

const grantSchema = z
  .object({ account_id: uuid, membership_id: uuid, invitation_id: uuid.nullable() })
  .strict();
export type Membership = VerifiedMember & {
  displayName: string;
  productAdmin: boolean;
  adminVersion: bigint;
};

const fixture = member.extend({
  tenant_id: uuid,
  account_type: z.enum(['PERSONAL', 'PLATFORM', 'TENANT_ADMIN']).default('PERSONAL'),
  account_active: z.boolean().default(true),
  membership_version: iamVersion.default(1),
  admin_version: iamVersion.default(1),
  product_admin: z.boolean().default(false),
  invitation_id: uuid.nullable().default(null),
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
  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly runtime?: RuntimeV2,
  ) {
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

  private async call(suffix: string, body?: { membership_ids: string[] }): Promise<unknown> {
    const path = '/internal/iam/tenants/' + requestContext.requireTenant() + suffix;
    const result = await internalRequest(this.config, path, body);
    if (result.status === 200) return result.data;
    const search = suffix.startsWith('/members?');
    if (!search && result.status === 429)
      throw unavailable(
        upstreamDetails('AUTH_STATE_UNAVAILABLE', result.data.request_id, result.retryAfter),
      );
    if (
      suffix.endsWith('/invitation-grant') &&
      result.status === 404 &&
      result.data.code === 'MEMBERSHIP_NOT_FOUND'
    )
      return undefined;
    throw internalFailure(result, search);
  }

  async search(
    input: unknown,
    remember?: (members: { membership_id: string; account_id: string }[]) => Promise<void>,
  ) {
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
      const result = searchResult.safeParse(await this.call('/members?' + params));
      if (
        !result.success ||
        result.data.page !== page ||
        result.data.size !== limit ||
        result.data.items.length > limit
      )
        throw unavailable();
      ({ items, total } = result.data);
    }
    if (new Set(items.map((row) => row.membership_id)).size !== items.length) throw unavailable();
    await remember?.(items.map(({ membership_id, account_id }) => ({ membership_id, account_id })));
    return {
      items: items.map((item) => ({ membership_id: item.membership_id, name: item.display_name })),
      next_cursor:
        page * limit < total && requestContext.hasSubject()
          ? encodeCursor(resource, page + 1)
          : null,
    };
  }

  // 策略与目标由服务端职责决定。交互主体必须与当前已验证的任职相同。
  private async candidatesV2<K extends 'listCandidates' | 'checkEligibility'>(
    route: K,
    body: V2Request<K>,
    orgVersion: number,
  ) {
    if (!this.runtime) throw unavailable();
    const tenant = requestContext.requireTenant();
    if ('operator' in body) {
      const member = requestContext.requireMember();
      const { subject, org_authz_version } = body.operator;
      if (
        subject.account_id !== member.accountId ||
        subject.membership_id !== member.membershipId ||
        org_authz_version !== orgVersion
      )
        fail('ACCESS_DENIED');
    }
    const result = await this.runtime.call(tenant, route, body);
    if (result.org_authz_version !== orgVersion) fail('VERSION_CONFLICT');
    const requested = body.membership_ids;
    if (requested && result.items.some((item) => !requested.includes(item.membership_id)))
      throw unavailable();
    return result;
  }

  async candidates(body: V2Request<'listCandidates'>, orgVersion: number) {
    return this.candidatesV2('listCandidates', body, orgVersion);
  }

  async eligibility(body: V2Request<'checkEligibility'>, orgVersion: number) {
    const result = await this.candidatesV2('checkEligibility', body, orgVersion);
    const flags = new Map(result.items.map((item) => [item.membership_id, item.eligible]));
    if (
      flags.size !== body.membership_ids.length ||
      body.membership_ids.some((id) => !flags.has(id))
    )
      throw unavailable();
    return flags;
  }

  async verify(tenant: string, membershipIds: string[]): Promise<Membership[]> {
    if (tenant !== requestContext.requireTenant()) throw new ForbiddenException();
    const ids: string[] = parse(activeIds, membershipIds);
    const remaining = new Set(ids);
    const raw = this.fixtures
      ? {
          items: this.fixtures
            .filter(
              (row) =>
                row.tenant_id === tenant &&
                row.account_type === 'PERSONAL' &&
                remaining.has(row.membership_id),
            )
            .map((row) => ({
              membership_id: row.membership_id,
              account_id: row.account_id,
              display_name: row.display_name,
              membership_status: row.member_status,
              account_status: row.account_active ? 'ACTIVE' : 'DISABLED',
              membership_version: row.membership_version,
              admin_version: row.admin_version,
              product_admin: row.product_admin,
            })),
        }
      : await this.call('/memberships/verify', { membership_ids: ids });
    // UNKNOWN is valid on the wire but never sufficient for an authorization decision.
    const result = resultSchema.safeParse(raw);
    if (!result.success || result.data.items.length !== ids.length) unconfirmed();
    const unknown: string[] = [];
    const members: Membership[] = [];
    for (const row of result.data.items) {
      if (!remaining.delete(row.membership_id)) unconfirmed();
      if (row.membership_status === 'UNKNOWN') {
        unknown.push(row.membership_id);
        continue;
      }
      members.push({
        membershipId: row.membership_id,
        accountId: row.account_id,
        displayName: row.display_name,
        membershipStatus: row.membership_status,
        accountStatus: row.account_status,
        membershipVersion: BigInt(row.membership_version),
        adminVersion: BigInt(row.admin_version),
        productAdmin: row.product_admin,
      });
    }
    if (unknown.length) throw new UnknownMemberships(unknown);
    return members;
  }

  async one(membershipId: string, accountId?: string) {
    const [member] = await this.verify(requestContext.requireTenant(), [membershipId]);
    if (accountId !== undefined && member.accountId !== accountId) unconfirmed();
    return member;
  }

  async invitation() {
    const tenant = requestContext.requireTenant();
    const { membershipId, accountId } = requestContext.requireMember();
    if (this.fixtures) {
      const row = this.fixtures.find(
        (item) =>
          item.membership_id === membershipId &&
          item.account_id === accountId &&
          eligible(item, tenant),
      );
      if (!row) unconfirmed();
      return row.invitation_id;
    }
    const raw = await this.call('/memberships/' + membershipId + '/invitation-grant');
    if (raw === undefined) {
      // 404 may reflect a concurrent status change. Only C04 can confirm it.
      const current = await this.one(membershipId, accountId);
      if (current.membershipStatus === 'ACTIVE' && current.accountStatus === 'ACTIVE')
        unconfirmed();
      return current;
    }
    const result = grantSchema.safeParse(raw);
    if (
      !result.success ||
      result.data.membership_id !== membershipId ||
      result.data.account_id !== accountId
    )
      unconfirmed();
    return result.data.invitation_id;
  }
}
