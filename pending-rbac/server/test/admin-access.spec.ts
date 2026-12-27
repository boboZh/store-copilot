import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { requestContext } from '../src/common/context/request-context';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { ProfileService } from '../src/modules/auth/profile.service';
import { MemberDirectory } from '../src/modules/members/member-directory';
import { OrganizationAdmin, WebIdentity } from '../src/modules/organization/organization-admin';
import { OrganizationPolicy } from '../src/modules/organization/organization-policy';
import { StoreAccessService } from '../src/modules/permissions/store-access.service';
import { TagPolicy } from '../src/modules/tags/tag-policy';
import { TransferAdmin } from '../src/modules/transfers/transfer-admin';
import { TransferPolicy } from '../src/modules/transfers/transfer-policy';

describe('independent web administration permissions', () => {
  const config = new ConfigService({
    BFF_CLIENT_ID: 'web',
    ORG_ADMIN_BINDINGS: 'A:org,A:both',
    WORK_ADMIN_BINDINGS: 'A:work,A:both',
    TAG_ADMIN_BINDINGS: 'A:both',
  });
  const org = new OrganizationPolicy(config);
  const work = new TransferPolicy(config);
  const roles = jest.fn().mockResolvedValue([]);
  const access = new StoreAccessService(
    {
      userStoreRole: { findFirst: async () => null, findMany: roles },
      $transaction: (work: () => Promise<unknown>) => work(),
    } as unknown as PrismaService,
    {} as never,
  );
  const profile = new ProfileService(access, org, new TagPolicy(config), work, config, {} as never);
  const web = { authenticate: async () => {} } as unknown as WebIdentity;
  const organization = new OrganizationAdmin(web, org);
  const activeName = jest.fn().mockResolvedValue('王管理员');
  const transfer = new TransferAdmin(web, work, access, {
    activeName,
  } as unknown as MemberDirectory);
  const ctx = {} as ExecutionContext;

  it.each([
    ['org', ['home:view', 'organization:manage', 'member:manage']],
    ['work', ['home:view', 'work:handover']],
    ['both', ['home:view', 'organization:manage', 'member:manage', 'work:handover']],
  ] as const)('allows %s without manufacturing store access', async (user, permissions) => {
    await requestContext.run({ requestId: 'test' }, async () => {
      requestContext.setUser(user, 'A');
      expect(await profile.load(user, 'A', 'web')).toMatchObject({
        roles: [],
        stores: [],
        supervised_store_ids: [],
        permissions,
      });
      if (user === 'work')
        await expect(organization.canActivate(ctx)).rejects.toMatchObject({ status: 403 });
      else expect(await organization.canActivate(ctx)).toBe(true);
      if (user === 'org')
        await expect(transfer.canActivate(ctx)).rejects.toMatchObject({ status: 403 });
      else {
        expect(await transfer.canActivate(ctx)).toBe(true);
        expect(await transfer.operator()).toEqual({ userId: user, name: '王管理员' });
        expect(activeName).toHaveBeenCalledWith(user);
      }
      await expect(access.requireStore('store', 'A')).rejects.toMatchObject({ status: 403 });
      await expect(access.memoCardWhere('store')).rejects.toMatchObject({ status: 403 });
    });
  });

  it('returns only the empty home outside the authorized WEB client and tenant', async () => {
    await requestContext.run({ requestId: 'test' }, async () => {
      await expect(profile.load('org', 'A')).resolves.toMatchObject({
        roles: [],
        stores: [],
        permissions: ['home:view'],
      });
      await expect(profile.load('org', 'A', 'other')).resolves.toMatchObject({
        roles: [],
        stores: [],
        permissions: ['home:view'],
      });
      await expect(profile.load('org', 'B', 'web')).resolves.toMatchObject({
        roles: [],
        stores: [],
        permissions: ['home:view'],
      });
      await expect(profile.load('ordinary', 'A', 'web')).resolves.toMatchObject({
        roles: [],
        stores: [],
        permissions: ['home:view'],
      });
    });
  });
});

describe('store access snapshot', () => {
  const original = { id: '00000000-0000-4000-8000-000000000001' };
  const moved = { id: '00000000-0000-4000-8000-000000000002' };

  function fixture(roleCode = 'SUPERVISOR', inTransaction = false) {
    const binding = { roleCode, storeId: original.id, store: original };
    const live = { bindings: [binding], stores: [original] };
    let snapshot = inTransaction ? { ...live } : null;
    const db = {
      get inTransaction() {
        return !!snapshot;
      },
      $transaction: jest.fn(async (work: () => Promise<unknown>) => {
        snapshot = { ...live };
        try {
          return await work();
        } finally {
          snapshot = null;
        }
      }),
      userStoreRole: {
        findFirst: jest.fn(async () =>
          live.bindings.some((role) => role.roleCode === 'SUPERVISOR') ? { id: 'role' } : null,
        ),
        findMany: jest.fn(async () => {
          expect(snapshot).not.toBeNull();
          const bindings = (snapshot ?? live).bindings;
          // A separate writer disables the binding and then moves another store into scope.
          live.bindings = [];
          live.stores = [original, moved];
          return bindings;
        }),
      },
      supervisorScope: {
        findMany: jest.fn(async () => {
          expect(snapshot).not.toBeNull();
          return [{ scopeType: 'REGION', scopeId: 'north' }];
        }),
      },
      region: {
        findMany: jest.fn(async () => {
          expect(snapshot).not.toBeNull();
          return [{ path: '/north/' }];
        }),
      },
      store: { findMany: jest.fn(async () => (snapshot ?? live).stores) },
    };
    const redis = {
      readScope: jest.fn().mockResolvedValue({ generation: '7', stores: null }),
      cacheScope: jest.fn().mockResolvedValue(undefined),
    };
    const access = new StoreAccessService(db as unknown as PrismaService, redis as never);
    const load = () => requestContext.runForTenant('A', () => access.forProfile(), 'user');
    return { db, redis, live, load };
  }

  it('distinguishes direct, overlapping and supervised stores in the same profile', async () => {
    const { db, live, redis } = fixture();
    const config = new ConfigService({ BFF_CLIENT_ID: 'web' });
    const service = new ProfileService(
      new StoreAccessService(db as unknown as PrismaService, redis as never),
      new OrganizationPolicy(config),
      new TagPolicy(config),
      new TransferPolicy(config),
      config,
      {} as never,
    );
    // The supervisor binding points at the manager's store, independently of the grant.
    const bindings = [...live.bindings, { ...live.bindings[0], roleCode: 'MANAGER' }];
    async function read(stores: typeof live.stores) {
      live.bindings = bindings;
      live.stores = stores;
      return service.load('user', 'A');
    }
    const separate = await read([moved]);
    const overlap = await read([original, moved]);
    expect(separate.stores.map((s) => s.id)).toEqual([original.id, moved.id]);
    expect(overlap.stores).toEqual(separate.stores);
    expect(overlap.roles).toEqual(separate.roles);
    expect(separate.supervised_store_ids).toEqual([moved.id]);
    expect(overlap.supervised_store_ids).toEqual([original.id, moved.id]);
    const revoked = await read([]);
    expect(revoked.supervised_store_ids).toEqual([]);
    expect(revoked.stores.map((s) => s.id)).toEqual([original.id]);
  });

  it('never combines an old binding with a later store move', async () => {
    const { db, redis, load } = fixture();
    const cacheWrites: boolean[] = [];
    redis.cacheScope.mockImplementation(async () => {
      cacheWrites.push(db.inTransaction);
    });
    const result = await load();
    expect([...result.stores.keys()]).toEqual([original.id]);
    expect(result.supervised).toEqual(new Set([original.id]));
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: 'RepeatableRead',
    });
    expect(redis.readScope).toHaveBeenCalledWith('user');
    expect(redis.cacheScope).toHaveBeenCalledWith('user', [original.id], '7');
    expect(cacheWrites).toEqual([false]);
    expect(redis.readScope.mock.invocationCallOrder[0]).toBeLessThan(
      db.$transaction.mock.invocationCallOrder[0],
    );
    expect((await load()).stores.size).toBe(0);
    expect(redis.cacheScope).toHaveBeenCalledTimes(1);
  });

  it('rechecks a binding revoked during the cache read before expanding scopes', async () => {
    const { db, redis, live, load } = fixture();
    redis.readScope.mockImplementationOnce(async () => {
      live.bindings = [];
      live.stores = [original, moved];
      return { generation: '7', stores: null };
    });
    expect((await load()).stores.size).toBe(0);
    expect(db.supervisorScope.findMany).not.toHaveBeenCalled();
    expect(redis.cacheScope).not.toHaveBeenCalled();
  });

  it('intersects cache hits with current grants and active stores', async () => {
    const { db, redis, load } = fixture();
    const ids = [original.id, moved.id];
    redis.readScope.mockResolvedValueOnce({ generation: '7', stores: ids });
    expect((await load()).supervised).toEqual(new Set([original.id]));
    expect(db.store.findMany).toHaveBeenCalledWith({
      where: {
        status: 'ACTIVE',
        region: { status: 'ACTIVE' },
        id: { in: ids },
        OR: [
          { id: { in: [] } },
          { region: { OR: [{ path: '/north/' }, { path: { startsWith: '/north/' } }] } },
        ],
      },
      orderBy: { id: 'asc' },
    });
    expect(redis.cacheScope).not.toHaveBeenCalled();
  });

  it('reads direct memberships and included stores together without Redis', async () => {
    const { db, redis, load } = fixture('STAFF');
    expect((await load()).stores.get(original.id)).toEqual(original);
    expect(db.userStoreRole.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: 'user',
          roleCode: 'SUPERVISOR',
          status: 'ACTIVE',
        }),
      }),
    );
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: 'RepeatableRead',
    });
    expect(redis.readScope).not.toHaveBeenCalled();
    expect(redis.cacheScope).not.toHaveBeenCalled();
  });

  it('reuses an existing transaction and bypasses both cache operations', async () => {
    const { db, redis, load } = fixture('SUPERVISOR', true);
    expect((await load()).supervised).toEqual(new Set([original.id]));
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.userStoreRole.findFirst).not.toHaveBeenCalled();
    expect(redis.readScope).not.toHaveBeenCalled();
    expect(redis.cacheScope).not.toHaveBeenCalled();
  });
});
