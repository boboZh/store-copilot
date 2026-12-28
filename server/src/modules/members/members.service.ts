import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { Models, PrismaService } from '../../infra/prisma/prisma.service';
import { RedisService } from '../../infra/redis/redis.service';
import { ProfileService } from '../auth/profile.service';
import { grantQuery, grantUpdate, pagination, Scope } from '../organization/inputs';
import { ProtectedTransactions } from '../organization/write-transaction';
import { changed, denied, unconfirmed } from '../permissions/authorization-errors';
import {
  Allocation,
  allocationAccess,
  checkAllocation,
  grantView,
  GrantRow,
  scopeRows,
  visibleScopes,
  withGrant,
} from '../permissions/grant-boundary';
import { verifyMembers } from '../permissions/eligibility';
import { withinRegion } from '../../infra/prisma/store-scope';
import { ResourceResolver } from '../permissions/store-access.service';
import { MemberDirectory, Membership } from './member-directory';

type Command =
  | { op: 'grant.create'; input: Allocation; key: string }
  | { op: 'grant.update'; input: z.infer<typeof grantUpdate>; id: string; ifMatch: string }
  | { op: 'grant.revoke'; id: string; ifMatch: string };

function resource(id: string) {
  return { kind: 'resource', id } as const;
}
const workspace: ResourceResolver = async (_tx, actor, _op, id) => ({
  id,
  tenantId: actor.tenantId,
  storeIds: [],
  revision: 0n,
  permitted: id === actor.tenantId,
});

async function current(tx: Models, id: string) {
  const row = await tx.memberGrant.findFirst({
    where: { id, status: 'ACTIVE' },
    include: withGrant,
  });
  if (!row) throw new NotFoundException();
  return row;
}
function allocation(cmd: Command, old: GrantRow | null): Allocation {
  if (cmd.op === 'grant.create') return cmd.input;
  if (!old) throw new NotFoundException();
  return {
    membership_id: old.membershipId,
    role_id: old.roleId,
    ...(cmd.op === 'grant.update' ? cmd.input : { use_scopes: [] }),
  };
}
function candidateKey(id: string) {
  return 'member-account:' + id;
}

@Injectable()
export class MembersService {
  constructor(
    private readonly transactions: ProtectedTransactions,
    private readonly db: PrismaService,
    private readonly directory: MemberDirectory,
    private readonly profiles: ProfileService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  async search(query: unknown) {
    const target = resource(requestContext.requireTenant());
    const check = () =>
      this.transactions.read(
        { op: 'member.read', target, resolve: workspace },
        async () => undefined,
      );
    await check();
    const result = await this.directory.search(query, async (rows) => {
      // Only retain the immutable account association, never the eligibility verdict.
      await Promise.all(
        rows.map((row) =>
          this.redis.set(candidateKey(row.membership_id), row.account_id, 8 * 3600),
        ),
      );
    });
    await check();
    return result;
  }

  async list(query: z.infer<typeof grantQuery>) {
    const { cursor, limit, ...filters } = query;
    const { args, page } = pagination('grants:' + JSON.stringify(filters), {
      cursor,
      limit: String(limit),
    });
    const result = await this.transactions.read(
      { op: 'grant.read', target: resource(requestContext.requireTenant()), resolve: workspace },
      async (tx, { plan }) => {
        const visible = await visibleScopes(tx, plan);
        const where: Prisma.MemberGrantWhereInput = {
          ...args.where,
          status: 'ACTIVE',
          membershipId: filters.membership_id,
          roleId: filters.role_id,
          role: { deletedAt: null },
          grantScopes: { some: { purpose: 'USE', ...visible } },
        };
        const targets: Prisma.GrantScopeWhereInput[] = [];
        if (filters.store_id) {
          const store = await tx.store.findFirst({
            where: { id: filters.store_id },
            include: { region: true },
          });
          if (!store) throw new NotFoundException();
          if (
            !plan.tenantWide &&
            !plan.storeIds.includes(store.id) &&
            !plan.regionRoots.some((root) => withinRegion(store.region.path, root))
          )
            throw new NotFoundException();
          targets.push({
            OR: [
              { kind: 'TENANT' },
              { storeId: store.id },
              { regionId: { in: store.region.path.split('/').filter(Boolean) } },
            ],
          });
        }
        if (filters.region_id) {
          const region = await tx.region.findFirst({ where: { id: filters.region_id } });
          if (
            !region ||
            (!plan.tenantWide && !plan.regionRoots.some((root) => withinRegion(region.path, root)))
          )
            throw new NotFoundException();
          targets.push({
            OR: [
              { kind: 'TENANT' },
              { regionId: { in: region.path.split('/').filter(Boolean) } },
              { store: { region: { path: { startsWith: region.path } } } },
              { region: { path: { startsWith: region.path } } },
            ],
          });
        }
        where.AND = targets.map((filter) => ({
          grantScopes: { some: { purpose: 'USE', AND: [visible, filter] } },
        }));
        const rows = await tx.memberGrant.findMany({
          ...args,
          where,
          include: {
            profile: true,
            _count: { select: { grantScopes: true } },
            grantScopes: { ...withGrant.grantScopes, where: visible },
          },
        });
        const result = page(rows, (row) => row);
        const access = await allocationAccess(tx, requestContext.requireSubject(), result.items);
        return { ...result, ...access };
      },
    );
    // Verify only the visible page, after releasing the read snapshot. A removed
    // relation invalidates the tenant version and the stale page must be reread.
    const profiles = new Map(result.items.map((row) => [row.membershipId, row.profile]));
    const people = new Map<string, Membership>();
    await verifyMembers([...profiles.values()], async (tenant, ids) => {
      const batch = await this.directory.verify(tenant, ids);
      for (const row of batch) people.set(row.membershipId, row);
      return batch;
    });
    for (const [id, member] of people) {
      const current = profiles.get(id)!;
      if (
        member.membershipStatus === 'REMOVED' ||
        member.membershipVersion !== current.lastMembershipVersion ||
        member.adminVersion !== current.lastAdminVersion
      )
        await this.profiles.observe(member);
    }
    // A concurrent IAM observation can advance a profile without changing tenant authz.
    // Recheck the page and the actor together after all remote work has finished.
    await this.transactions.readScope('grant.read', async (tx) => {
      if (!people.size) return;
      const latest = await tx.businessProfile.findMany({
        where: { membershipId: { in: [...people.keys()] } },
        select: {
          membershipId: true,
          accountId: true,
          lastMembershipVersion: true,
          lastAdminVersion: true,
        },
      });
      if (latest.length !== people.size) unconfirmed();
      for (const profile of latest) {
        const member = people.get(profile.membershipId);
        if (!member || member.accountId !== profile.accountId) unconfirmed();
        if (
          member.membershipVersion !== profile.lastMembershipVersion ||
          member.adminVersion !== profile.lastAdminVersion
        )
          changed();
      }
    });
    return {
      assignable_role_ids: result.assignable_role_ids,
      assign_scopes: result.assign_scopes,
      items: result.items.map((row) => {
        const person = people.get(row.membershipId)!;
        const active = person.membershipStatus === 'ACTIVE' && person.accountStatus === 'ACTIVE';
        return {
          ...grantView(row),
          name: person.displayName,
          allowed_operations: (result.allowed.get(row.id) ?? []).filter(
            (op) => active || op !== 'grant.update',
          ),
        };
      }),
      next_cursor: result.next_cursor,
    };
  }

  async save(cmd: Command) {
    const actor = requestContext.requireSubject();
    const { tenantId } = actor;
    const previous = cmd.op === 'grant.create' ? null : await current(this.db, cmd.id);
    const input = allocation(cmd, previous);
    const { membership_id: membershipId, role_id: roleId } = input;
    const target = resource(cmd.op === 'grant.create' ? roleId : cmd.id);
    let verified: Membership | undefined;
    let started = 0;
    let assign: Scope[] = [];
    let response: ReturnType<typeof grantView> | undefined;
    const verifyTarget = async () => {
      await this.transactions.read(
        {
          op: cmd.op,
          target,
          resolve: async (tx, subject, _op, id) => {
            await checkAllocation(tx, subject, input, previous, cmd.op === 'grant.revoke');
            return {
              tenantId,
              id,
              revision: previous?.revision ?? 0n,
              storeIds: [],
              permitted: true,
            };
          },
        },
        async () => undefined,
      );
      if (cmd.op === 'grant.revoke') return;
      const expected =
        previous?.profile.accountId ?? (await this.redis.get(candidateKey(membershipId)));
      started = Date.now();
      verified = await this.profiles.precreate(membershipId, expected ?? undefined);
    };
    const project = async (tx: Models, row: GrantRow) => {
      if (
        await tx.rolePermission.count({
          where: { roleId: actor.roleId, permissionCode: 'grant.read' },
        })
      )
        response = grantView(row);
    };
    const saved = await this.transactions.write(
      {
        op: cmd.op,
        target,
        relatedMembershipIds: [membershipId],
        prepare: verifyTarget,
        ifMatch: cmd.op === 'grant.create' ? undefined : cmd.ifMatch,
        idempotencyKey: cmd.op === 'grant.create' ? cmd.key : undefined,
        payload: input,
        resolve: async (tx, subject, _op, id) => {
          const row = cmd.op === 'grant.create' ? null : await current(tx, id);
          if (
            row &&
            (row.roleId !== roleId ||
              row.membershipId !== membershipId ||
              row.revision !== previous?.revision)
          )
            changed('REVISION_CONFLICT');
          if (cmd.op !== 'grant.revoke') {
            const profile = await tx.businessProfile.findFirstOrThrow({ where: { membershipId } });
            if (
              !verified ||
              verified.accountId !== profile.accountId ||
              verified.membershipVersion !== profile.lastMembershipVersion ||
              verified.adminVersion !== profile.lastAdminVersion ||
              Date.now() - started > Number(this.config.get('IAM_TIMEOUT_MS', 3000))
            )
              unconfirmed();
            if (profile.removedAt || profile.accessStatus !== 'ACTIVE')
              denied('BUSINESS_CONDITION_DENIED');
          }
          assign = await checkAllocation(tx, subject, input, row, cmd.op === 'grant.revoke');
          return { tenantId, id, revision: row?.revision ?? 0n, storeIds: [], permitted: true };
        },
        canReplay: async (tx, id) => {
          const row = await current(tx, id);
          if (row.membershipId !== membershipId || row.roleId !== roleId) return false;
          await checkAllocation(tx, actor, input, row);
          await project(tx, row);
          return true;
        },
      },
      async (tx, checked) => {
        let id: string;
        if (cmd.op === 'grant.create') {
          if (await tx.memberGrant.count({ where: { membershipId, roleId, status: 'ACTIVE' } }))
            changed('REVISION_CONFLICT');
          const row = await tx.memberGrant.create({
            data: { tenantId, membershipId, roleId, status: 'ACTIVE' },
          });
          id = row.id;
        } else {
          id = cmd.id;
          const result = await tx.memberGrant.updateMany({
            where: { id, status: 'ACTIVE', revision: checked.revision },
            data: {
              revision: { increment: 1 },
              ...(cmd.op === 'grant.revoke' && { status: 'REVOKED', revokedAt: new Date() }),
            },
          });
          if (result.count !== 1) changed('REVISION_CONFLICT');
          await tx.grantScope.deleteMany({ where: { grantId: id } });
        }
        if (cmd.op !== 'grant.revoke') {
          await tx.grantScope.createMany({
            data: [
              ...scopeRows(tenantId, id, 'USE', input.use_scopes),
              ...scopeRows(tenantId, id, 'ASSIGN', assign),
            ],
          });
          await project(tx, await current(tx, id));
        }
        return { id, count: 1 };
      },
    );
    return cmd.op === 'grant.revoke'
      ? { id: saved.id }
      : (response ?? { receipt_only: true, ids: [saved.id], committed: true });
  }
}
