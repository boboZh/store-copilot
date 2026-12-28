import { builtins, catalog } from '../src/modules/permissions/catalog';
import { randomUUID } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { requestContext } from '../src/common/context/request-context';
import { PrismaService } from '../src/infra/prisma/prisma.service';

import { db, redis, config, raw } from './rbac-fixture';
const tenantId = randomUUID();
const other = randomUUID();
const accountId = randomUUID();
const membershipId = randomUUID();
const rehire = randomUUID();
const member = { accountId, membershipId };
const asMember = <T>(fn: () => PromiseLike<T>) => requestContext.runForTenant(tenantId, fn, member);
const roleId = randomUUID();
const grantId = randomUUID();
const sessionRef = 'a'.repeat(64);
const clientId = 'cli_00000000000040008000000000000001';
const session = {
  tenantId,
  clientId,
  sessionRef,
  membershipId,
  roleId,
  grantId,
  expiresAt: new Date(Date.now() + 60000),
};
const grant = { tenantId, roleId, membershipId, status: 'ACTIVE' };

beforeAll(async () => {
  for (const tenant of [tenantId, other]) {
    await requestContext.runForTenant(tenant, async () => {
      await db.$transaction(async (tx) => {
        await tx.tenantAuthz.create({ data: { tenantId: tenant } });
        await tx.businessProfile.createMany({
          data: [membershipId, rehire].map((id) => ({
            tenantId: tenant,
            membershipId: id,
            accountId,
            nameSnapshot: '甲',
            accessStatus: 'ACTIVE',
          })),
        });
        await tx.roleDefinition.create({
          data: {
            tenantId: tenant,
            id: roleId,
            kind: 'CUSTOM',
            name: '店长副本',
            status: 'ACTIVE',
          },
        });
      });
    });
  }
  await asMember(async () => {
    await db.memberGrant.create({ data: { ...grant, id: grantId } });
    await db.roleSession.create({ data: session });
  });
});

it('exposes tenant-bound delegates for the whole target schema and no legacy models', async () => {
  expect(() => db.tenantAuthz).toThrow(ForbiddenException);
  await asMember(async () => {
    for (const name of Object.values(Prisma.ModelName)) {
      const getter = name[0].toLowerCase() + name.slice(1);
      expect(Reflect.get(db, getter)).toBeDefined();
    }
    expect('userStoreRole' in db || 'supervisorScope' in db).toBe(false);
    expect(await db.businessProfile.count({ where: { accountId } })).toBe(2);
    expect(await db.roleDefinition.findMany({ select: { tenantId: true } })).toEqual([
      { tenantId },
    ]);
    await expect(
      db.businessProfile.findUnique({
        where: { tenantId_membershipId: { tenantId: other, membershipId } },
      }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      db.roleDefinition.findMany({ cursor: { tenantId_id: { tenantId: other, id: roleId } } }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      db.tenantAuthz.update({ where: { tenantId }, data: { tenantId: { set: other } } }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      db.memberGrant.createMany({ data: [{ ...grant, tenantId: other }] }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      db.businessProfile.update({
        where: { tenantId_membershipId: { tenantId, membershipId } },
        data: { memberGrants: { deleteMany: {} } },
      }),
    ).rejects.toThrow(ForbiddenException);
  });
});

it('keeps the same account’s new membership separate, including inside transactions', async () => {
  await asMember(async () => {
    expect(requestContext.requireMember()).toEqual(member);
    expect(() =>
      requestContext.runForTenant(tenantId, async () => {}, { ...member, membershipId: rehire }),
    ).toThrow(ForbiddenException);
    await expect(db.lockTenantAuthz('share')).rejects.toThrow('交互事务');
    await db.$transaction(async (tx) => {
      expect(await db.lockTenantAuthz('share')).toEqual({ version: 1n, seedVersion: 0 });
      expect(await db.lockRoleSession(clientId, sessionRef)).toBe(membershipId);
      await db.lockProfiles([rehire, membershipId, rehire]);
      await expect(db.lockProfiles([randomUUID()])).rejects.toThrow(ForbiddenException);
      expect(await tx.memberGrant.count({ where: { membershipId: rehire } })).toBe(0);
      await expect(db.$transaction(async () => {})).rejects.toThrow('复用');
    });
    await expect(
      db.$transaction(async (tx) => {
        await db.lockTenantAuthz('update');
        await tx.tenantAuthz.update({ where: { tenantId }, data: { version: { increment: 1 } } });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect((await db.tenantAuthz.findFirstOrThrow()).version).toBe(1n);
  });
});

it('rejects mismatched tenant, account, session and grant edges in PostgreSQL', async () => {
  await expect(
    raw.grantScope.create({ data: { tenantId: other, grantId, kind: 'TENANT', purpose: 'USE' } }),
  ).rejects.toMatchObject({ code: 'P2003' });
  await expect(
    raw.invitationReceipt.create({
      data: { tenantId, membershipId, accountId: randomUUID(), invitationId: randomUUID() },
    }),
  ).rejects.toMatchObject({ code: 'P2003' });
  await expect(raw.memberGrant.create({ data: grant })).rejects.toMatchObject({ code: 'P2002' });
  await expect(
    raw.roleSession.create({
      data: { ...session, sessionRef: 'b'.repeat(64), membershipId: rehire },
    }),
  ).rejects.toThrow('Mismatched session grant');
  await expect(
    raw.roleSession.create({ data: { ...session, sessionRef: 'b'.repeat(64), grantId: null } }),
  ).rejects.toThrow('Mismatched session grant');
  await expect(
    raw.roleSession.updateMany({ where: { tenantId }, data: { membershipId: rehire } }),
  ).rejects.toThrow('Protected fields');
});

it('enforces scope shape and NULLS NOT DISTINCT, retaining separate USE and ASSIGN rows', async () => {
  const scope = { tenantId, grantId, purpose: 'USE', kind: 'TENANT' };
  await raw.grantScope.create({ data: scope });
  await raw.grantScope.create({ data: { ...scope, purpose: 'ASSIGN' } });
  await expect(raw.grantScope.create({ data: scope })).rejects.toMatchObject({ code: 'P2002' });
  await expect(raw.grantScope.create({ data: { ...scope, kind: 'REGION' } })).rejects.toThrow(
    /check constraint/,
  );
  await expect(
    raw.grantScope.create({ data: { ...scope, storeId: randomUUID() } }),
  ).rejects.toThrow(/check constraint/);
});

it('prevents direct seed writes, including changing the kind of a custom role', async () => {
  await expect(
    raw.tenantAuthz.update({ where: { tenantId }, data: { seedVersion: 2 } }),
  ).rejects.toThrow('Protected tenant control');
  await expect(
    raw.roleDefinition.updateMany({
      where: { tenantId },
      data: { kind: 'ADMIN', builtinCode: 'PRODUCT_ADMIN' },
    }),
  ).rejects.toThrow('Protected catalog');
  await expect(
    raw.roleDefinition.create({
      data: { tenantId, kind: 'PRESET', builtinCode: 'MANAGER', name: '店长', status: 'ACTIVE' },
    }),
  ).rejects.toThrow('Protected catalog');
  await expect(
    raw.permissionDefinition.create({
      data: {
        tenantId,
        code: 'memo.create',
        name: '记事',
        module: '记事',
        scopeKind: 'STORE',
        clients: ['WECHAT_MINI'],
        configurable: true,
      },
    }),
  ).rejects.toThrow('Protected catalog');
});

it('scopes confirmation and management receipts by tenant and membership', async () => {
  const resourceId = randomUUID();
  const confirmation = {
    tenantId,
    resourceId,
    action: 'TASK_CONFIRMED',
    resourceType: 'CONFIRMATION',
  };
  await raw.systemAuditLog.create({ data: confirmation });
  await raw.systemAuditLog.create({ data: { ...confirmation, tenantId: other } });
  await expect(raw.systemAuditLog.create({ data: confirmation })).rejects.toMatchObject({
    code: 'P2002',
  });
  const audit = {
    tenantId,
    operatorMembershipId: membershipId,
    operatorAccountId: accountId,
    operatorNameSnapshot: '甲',
    action: 'GRANT_CREATE',
    resourceType: 'GRANT',
    idempotencyKey: randomUUID(),
  };
  await raw.systemAuditLog.create({ data: audit });
  await raw.systemAuditLog.create({ data: { ...audit, operatorMembershipId: rehire } });
  await expect(raw.systemAuditLog.create({ data: audit })).rejects.toMatchObject({ code: 'P2002' });
});

it('allows both responsibilities on one profile and rejects partial or duplicate defaults', async () => {
  const region = await raw.region.create({ data: { tenantId, path: '/', name: '区域' } });
  const store = await raw.store.create({
    data: {
      tenantId,
      regionId: region.id,
      storeCode: 'A',
      name: '门店',
      lifecycleStage: 'REGULAR',
    },
  });
  const defaults = {
    tenantId,
    storeId: store.id,
    assigneeMembershipId: membershipId,
    assigneeNameSnapshot: '甲',
    reviewerMembershipId: membershipId,
    reviewerNameSnapshot: '甲',
  };
  await raw.storeDefault.create({ data: defaults });
  await expect(raw.storeDefault.create({ data: defaults })).rejects.toMatchObject({
    code: 'P2002',
  });
  await expect(
    raw.storeDefault.updateMany({ where: { tenantId }, data: { reviewerNameSnapshot: null } }),
  ).rejects.toThrow(/check constraint/);
  await expect(
    raw.storeDefault.updateMany({
      where: { tenantId },
      data: { assigneeMembershipId: randomUUID() },
    }),
  ).rejects.toMatchObject({ code: 'P2003' });
});

it('binds departures and removal timestamps to one employment period', async () => {
  const departure = {
    tenantId,
    membershipId: rehire,
    mode: 'NORMAL',
    status: 'OPEN',
    startedBy: membershipId,
    startedAt: new Date(),
  };
  await raw.departure.create({ data: departure });
  await expect(raw.departure.create({ data: departure })).rejects.toMatchObject({ code: 'P2002' });
  await expect(
    raw.departure.updateMany({ where: { tenantId }, data: { status: 'DONE' } }),
  ).rejects.toThrow(/check constraint/);
  await raw.departure.updateMany({
    where: { tenantId },
    data: {
      status: 'DONE',
      completedAt: new Date(),
      completedBy: membershipId,
      result: { remaining: 0 },
    },
  });
  const removed = {
    tenantId,
    membershipId: randomUUID(),
    accountId,
    nameSnapshot: '旧任职',
    accessStatus: 'DISABLED',
    removedAt: new Date(),
  };
  await raw.businessProfile.create({ data: removed });
  await expect(
    raw.businessProfile.updateMany({
      where: { tenantId, membershipId: removed.membershipId },
      data: { removedAt: null },
    }),
  ).rejects.toThrow('Protected fields');
  await expect(
    raw.businessProfile.create({
      data: { ...removed, membershipId: randomUUID(), lastAdminVersion: 9007199254740992n },
    }),
  ).rejects.toThrow(/check constraint/);
});

it('rejects a stale scoped delegate, invalid tenant IDs and missing member context', async () => {
  const delegate = await asMember(async () => db.memberGrant);
  await requestContext.runForTenant(other, async () => {
    expect(() => requestContext.requireMember()).toThrow(ForbiddenException);
    await expect(delegate.count()).rejects.toThrow(ForbiddenException);
  });
  expect(() => requestContext.runForTenant('NOT-A-UUID', async () => {})).toThrow(
    ForbiddenException,
  );
  requestContext.run({ requestId: randomUUID() }, () => {
    requestContext.setMember(tenantId, member);
    expect(() => requestContext.setMember(tenantId, { ...member, membershipId: rehire })).toThrow(
      ForbiddenException,
    );
    expect(() => requestContext.setMember(other, member)).toThrow(ForbiddenException);
    expect(requestContext.requireMember()).toEqual(member);
  });
});

describe('fixed v2 tenant initialization', () => {
  it('serializes two independent connections and matches every matrix column', async () => {
    const t = randomUUID();
    const second = new PrismaService(config, redis);
    try {
      await Promise.all(
        [db, second].map((client) => requestContext.runForTenant(t, () => client.ensureTenant(t))),
      );
    } finally {
      await second.onModuleDestroy();
    }
    await requestContext.runForTenant(t, async () => {
      expect(await db.tenantAuthz.findFirstOrThrow()).toMatchObject({ seedVersion: 2 });
      const roles = await db.roleDefinition.findMany({ include: { rolePermissions: true } });
      expect(roles).toHaveLength(6);
      for (const [code, name] of Object.entries(builtins)) {
        const role = roles.find((r) => r.builtinCode === code)!;
        expect(role).toMatchObject({
          name,
          status: 'ACTIVE',
          kind: code === 'PRODUCT_ADMIN' ? 'ADMIN' : 'PRESET',
        });
        expect(role.rolePermissions.map((edge) => edge.permissionCode).sort()).toEqual(
          catalog
            .filter((op) => op.roles.some((r) => r === code))
            .map((op) => op.code)
            .sort(),
        );
      }
      expect(roles.flatMap((role) => role.rolePermissions)).toHaveLength(163);
      const permissions = await db.permissionDefinition.findMany();
      expect(permissions.some((p) => p.code.startsWith('wechat.'))).toBe(false);
      await expect(db.tenantAuthz.updateMany({ data: { seedVersion: 1 } })).rejects.toThrow(
        'Protected tenant control',
      );
      expect(permissions).toHaveLength(84);
      for (const op of catalog) {
        expect(permissions.find((p) => p.code === op.code)).toMatchObject({
          name: op.name,
          module: op.module,
          clients: op.clients,
          scopeKind: op.scopeKind,
          configurable: op.configurable,
        });
      }
      for (const count of [
        db.memberGrant.count(),
        db.businessProfile.count(),
        db.store.count(),
        db.storeDefault.count(),
        db.delegatedRole.count(),
        db.delegatedPermission.count(),
      ])
        expect(await count).toBe(0);
      const groups = await db.tagCategory.findMany({ include: { items: true } });
      expect(groups).toHaveLength(13);
      for (const [stream, types, items] of [
        ['A', 7, 30],
        ['B', 6, 36],
      ] as const) {
        const categories = groups.filter((c) => c.workstream === stream);
        expect(categories).toHaveLength(types);
        expect(categories.flatMap((c) => c.items)).toHaveLength(items);
        for (const c of categories) expect(c.items.filter((i) => i.isDefaultOther)).toHaveLength(1);
      }
      expect(await db.tenantRule.findFirstOrThrow()).toMatchObject({
        lossDays: 7,
        lossCount: 5,
        sopDays: 30,
        sopStores: 2,
        sopCount: 3,
        tagLimit: 20,
      });
      const manager = roles.find((r) => r.builtinCode === 'MANAGER')!;
      await expect(
        db.roleDefinition.updateMany({ where: { id: manager.id }, data: { name: '改名' } }),
      ).rejects.toThrow('Protected catalog');
      await expect(db.rolePermission.deleteMany({ where: { roleId: manager.id } })).rejects.toThrow(
        'Protected catalog',
      );
      await expect(db.tenantAuthz.updateMany({ data: { seedVersion: 0 } })).rejects.toThrow(
        'Protected tenant control',
      );
      await expect(raw.$queryRaw`SELECT public.seed_builtin_v2(${t})`).rejects.toThrow(
        'already initialized',
      );
      const tag = await db.tagItem.findFirstOrThrow({ where: { isDefaultOther: false } });
      await db.tagItem.update({ where: { id: tag.id }, data: { name: '租户自定义标签' } });
      await db.tenantRule.updateMany({ data: { lossCount: 11 } });
      const custom = await db.roleDefinition.create({
        data: { tenantId: t, name: '自定义', kind: 'CUSTOM', status: 'ACTIVE' },
      });
      await db.rolePermission.create({
        data: { tenantId: t, roleId: custom.id, permissionCode: 'memo.create' },
      });
      await db.ensureTenant(t);
      expect(await db.tagItem.count()).toBe(66);
      expect(await db.tagItem.findUnique({ where: { id: tag.id } })).toMatchObject({
        name: '租户自定义标签',
      });
      expect(await db.tenantRule.findFirst()).toMatchObject({ lossCount: 11 });
      expect(await db.rolePermission.count({ where: { roleId: custom.id } })).toBe(1);
    });
  });

  it('shares the outer transaction and rolls back both initial setup and failed dictionary writes', async () => {
    const t = randomUUID();
    await requestContext.runForTenant(t, async () => {
      await expect(db.ensureTenant(other)).rejects.toThrow(ForbiddenException);
      await expect(
        db.$transaction(async () => {
          await db.ensureTenant(t);
          expect(await db.roleDefinition.count()).toBe(6);
          throw new Error('profile write failed');
        }),
      ).rejects.toThrow('profile write failed');
      expect(await db.tenantAuthz.count()).toBe(0);
      await db.tenantRule.create({ data: { tenantId: t } });
      await expect(db.ensureTenant(t)).rejects.toMatchObject({
        code: 'P2010',
        meta: { code: '23505' },
      });
      expect(await db.tenantAuthz.count()).toBe(0);
      expect(await db.roleDefinition.count()).toBe(0);
      expect(await db.permissionDefinition.count()).toBe(0);
      expect(await db.tagCategory.count()).toBe(0);
    });
  });
});

it('isolates identical subscription keys and allocates one sequence per request', async () => {
  const key = {
    membershipId,
    clientId,
    appId: 'example',
    templateId: 'example',
    scene: 'OVERDUE_ALERT' as const,
  };
  const requestId = randomUUID();
  const sequences: bigint[] = [];
  for (const tenant of [tenantId, other]) {
    await requestContext.runForTenant(tenant, async () => {
      const sequence = await db.$transaction(() => db.nextSubscriptionSequence());
      sequences.push(sequence);
      const receipt = {
        ...key,
        tenantId: tenant,
        requestId,
        sequence,
        sessionRef,
        contextVersion: 1n,
        subjectHash: 'a'.repeat(64),
        expiresAt: new Date(Date.now() + 60000),
      };
      await db.wechatSubscriptionReceipt.create({ data: receipt });
      await expect(db.wechatSubscriptionReceipt.create({ data: receipt })).rejects.toMatchObject({
        code: 'P2002',
      });
      await db.wechatSubscriptionPreference.create({
        data: { ...key, tenantId: tenant, sequence, status: 'PENDING' },
      });
      await expect(
        db.wechatSubscriptionPreference.create({
          data: { ...key, tenantId: tenant, sequence, status: 'DENIED' },
        }),
      ).rejects.toMatchObject({ code: 'P2002' });
      expect(await db.wechatSubscriptionReceipt.count({ where: { requestId } })).toBe(1);
      expect(await db.wechatSubscriptionPreference.count({ where: key })).toBe(1);
      await expect(
        db.wechatSubscriptionReceipt.deleteMany({
          where: { tenantId: tenant === other ? tenantId : other },
        }),
      ).rejects.toThrow(ForbiddenException);
    });
  }
  expect(sequences[1]).toBeGreaterThan(sequences[0]);
  await asMember(async () => {
    expect(
      (await db.wechatSubscriptionPreference.updateMany({ where: key, data: { status: 'DENIED' } }))
        .count,
    ).toBe(1);
    expect((await db.wechatSubscriptionReceipt.deleteMany({ where: { requestId } })).count).toBe(1);
  });
  expect(
    await raw.wechatSubscriptionPreference.findFirst({ where: { ...key, tenantId: other } }),
  ).toMatchObject({ status: 'PENDING' });
  expect(await raw.wechatSubscriptionReceipt.count({ where: { requestId } })).toBe(1);
});
