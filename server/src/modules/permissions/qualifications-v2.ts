import { requestContext } from '../../common/context/request-context';
import { fail } from '../../infra/base-platform/runtime-v2';
import type { V2Request } from '../../infra/base-platform/platform-v2';
import type { PrismaService, Models } from '../../infra/prisma/prisma.service';
import type { MemberDirectory } from '../members/member-directory';
import type { Operation } from './catalog';
import type { VerifiedMembers, Person } from './eligibility';

type Caller =
  | Pick<Extract<V2Request<'listCandidates'>, { operator: unknown }>, 'operator'>
  | { job_purpose: string };

// 查询与复核分开保存，不跨请求或作业使用。分批仅用于任职列表，完整门店集始终随每个请求发送。
export class Qualifications {
  private readonly decisions = new Map<string, Map<string, boolean>>();
  private readonly lists = new Map<string, Map<string, boolean>>();
  constructor(
    private readonly db: PrismaService,
    private readonly directory: MemberDirectory,
    private readonly caller: Caller,
    readonly version: number,
    private readonly purpose: 'NEW' | 'OPEN',
  ) {}
  async candidates(
    tx: Models,
    ops: readonly Operation[],
    stores: string[],
    verified?: VerifiedMembers,
    limited?: readonly string[],
  ): Promise<Person[]> {
    const ids = verified
      ? [...verified.members.keys()]
      : limited
        ? [...new Set(limited)]
        : undefined;
    const managed = ops.includes('memo.managed.read');
    const input = {
      ...this.caller,
      candidate_scope: managed ? ('EXCLUDE_SELF' as const) : ('ALLOW_SELF' as const),
      required_operations: [...new Set(ops)].sort(),
      store_ids: [...stores].sort(),
      purpose: this.purpose,
    };
    const key = JSON.stringify(input);
    const existing = ids ? this.decisions.get(key) : this.lists.get(key);
    const flags =
      (ids || this.db.holdingLocks ? existing : undefined) ?? new Map<string, boolean>();
    const version = this.version;
    if (ids) {
      const missing = ids.filter((id) => !flags.has(id));
      for (let i = 0; i < missing.length; i += 200) {
        if (this.db.holdingLocks) fail('AUTH_STATE_UNAVAILABLE');
        const result = await this.directory.eligibility(
          { ...input, membership_ids: missing.slice(i, i + 200) },
          version,
        );
        for (const [id, yes] of result) flags.set(id, yes);
      }
    } else if (!this.db.holdingLocks) {
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await this.directory.candidates(
          { ...input, limit: 100, ...(cursor && { cursor }) },
          version,
        );
        for (const p of page.items) {
          if (flags.has(p.membership_id)) fail('AUTH_STATE_UNAVAILABLE');
          flags.set(p.membership_id, true);
        }
        cursor = page.next_cursor;
        if (cursor && seen.has(cursor)) fail('AUTH_STATE_UNAVAILABLE');
        if (cursor) seen.add(cursor);
      } while (cursor);
    } else if (!existing) fail('AUTH_STATE_UNAVAILABLE');
    if (ids) this.decisions.set(key, flags);
    else this.lists.set(key, flags);
    const matches = (ids ?? [...flags.keys()]).filter((id) => flags.get(id));
    const profiles = await tx.businessProfile.findMany({
      where: { membershipId: { in: matches }, accessStatus: 'ACTIVE', removedAt: null },
    });
    if (!this.db.holdingLocks && matches.length > profiles.length) {
      const missing = matches.filter((id) => !profiles.some((p) => p.membershipId === id));
      for (let i = 0; i < missing.length; i += 200) {
        const rows = await this.directory.verify(
          requestContext.requireTenant(),
          missing.slice(i, i + 200),
        );
        await tx.businessProfile.createMany({
          skipDuplicates: true,
          data: rows
            .filter((r) => r.accountStatus === 'ACTIVE' && r.membershipStatus === 'ACTIVE')
            .map((r) => ({
              tenantId: requestContext.requireTenant(),
              membershipId: r.membershipId,
              accountId: r.accountId,
              nameSnapshot: r.displayName,
              accessStatus: 'ACTIVE',
              lastMembershipVersion: r.membershipVersion,
              lastAdminVersion: r.adminVersion,
            })),
        });
      }
      profiles.push(
        ...(await tx.businessProfile.findMany({
          where: { membershipId: { in: missing }, accessStatus: 'ACTIVE', removedAt: null },
        })),
      );
    }
    return profiles
      .flatMap((p) => {
        const v = verified?.members.get(p.membershipId);
        if (
          verified &&
          (!v || p.accountId !== v.accountId || v.membershipVersion < p.lastMembershipVersion)
        )
          fail('AUTH_STATE_UNAVAILABLE');
        if (v && (v.accountStatus !== 'ACTIVE' || v.membershipStatus !== 'ACTIVE')) return [];
        return [{ membershipId: p.membershipId, accountId: p.accountId }];
      })
      .sort((a, b) => a.membershipId.localeCompare(b.membershipId));
  }
}
