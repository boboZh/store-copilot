import { MembersController } from '../src/modules/members/members.controller';
import { MembersService } from '../src/modules/members/members.service';
import { BadRequestException, ExecutionContext } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { requestContext } from '../src/common/context/request-context';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { WebIdentity } from '../src/modules/organization/organization-admin';
import { OrganizationController } from '../src/modules/organization/organization.controller';
import { OrganizationService } from '../src/modules/organization/organization.service';

describe('management tenant binding', () => {
  const web = new WebIdentity(
    ...([
      { authenticate: async () => ({ sub: 'user', tenant_id: 'token-tenant' }) },
      { profile: async () => ({ user_id: 'user', tenant_id: 'B' }) },
      { canActivate: () => true },
      { webClientId: 'web' },
    ] as unknown as ConstructorParameters<typeof WebIdentity>),
  );

  function authenticate(headers: Record<string, string | undefined>) {
    const context = {
      switchToHttp: () => ({
        getResponse: () => ({ header: jest.fn() }),
        getRequest: () => ({
          headers: { cookie: '__Host-store-session=' + 'x'.repeat(43), ...headers },
        }),
      }),
    } as unknown as ExecutionContext;
    return web.authenticate(context);
  }

  it.each([{}, { 'x-expected-tenant-id': 'A' }])(
    'rejects missing or stale tenant %j',
    async (headers) => {
      await requestContext.run({ requestId: 'test' }, async () => {
        await expect(authenticate(headers as Record<string, string>)).rejects.toMatchObject({
          status: 409,
          response: { details: { reason: 'TENANT_MISMATCH' } },
        });
        expect(requestContext.getTenantId()).toBeUndefined();
      });
    },
  );

  it('accepts a matching page and keeps bearer identity independent of the header', async () => {
    await requestContext.run({ requestId: 'cookie' }, async () => {
      for (const headers of [{}, { 'x-expected-user-id': 'old' }]) {
        await expect(
          authenticate({ 'x-expected-tenant-id': 'B', ...headers }),
        ).rejects.toMatchObject({
          status: 409,
          response: { details: { reason: 'SESSION_CHANGED' } },
        });
      }
      await authenticate({ 'x-expected-tenant-id': 'B', 'x-expected-user-id': 'user' });
      expect(requestContext.requireTenant()).toBe('B');
    });
    await requestContext.run({ requestId: 'token' }, async () => {
      await authenticate({ authorization: 'Bearer test' });
      expect(requestContext.requireTenant()).toBe('token-tenant');
    });
  });
});

describe('region parent is immutable', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const parent = '00000000-0000-4000-8000-000000000002';
  const update = jest.fn().mockResolvedValue({ id, parentId: parent });
  const service = new OrganizationService({
    $transaction: (work: () => Promise<unknown>) => work(),
    region: {
      update,
      findUniqueOrThrow: async () => ({ parentId: parent, name: 'old' }),
      findMany: async () => [{ name: '华北区' }, { name: '华北区（3）' }],
    },
  } as unknown as PrismaService);
  const controller = new OrganizationController(service);

  it.each([
    { parent_id: '00000000-0000-4000-8000-000000000003' },
    { parent_id: null },
    { parent_id: id },
    { parent_id: parent },
    { path: '/other/' },
  ])('rejects hierarchy fields before writing %j', (change) => {
    update.mockClear();
    expect(() => controller.updateRegion(id, { name: 'new', ...change })).toThrow(
      BadRequestException,
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('assigns a distinct persisted sibling name without closing gaps', async () => {
    await controller.updateRegion(id, { name: '华北区' });
    expect(update.mock.lastCall[0].data.name).toBe('华北区（4）');
  });

  it('allows edits without rewriting hierarchy', async () => {
    await controller.updateRegion(id, { name: 'new', sort_order: 1, status: 'ACTIVE' });
    const { data } = update.mock.lastCall[0];
    expect(data).toEqual({ name: 'new', sortOrder: 1 });
    expect(data.status).toBeUndefined();
    expect(data).not.toHaveProperty('parentId');
    expect(data).not.toHaveProperty('path');
  });
});

describe('member binding identity', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const saveRole = jest.fn();
  const controller = new MembersController({ saveRole } as never, {} as never);

  it('only permits an explicit status change', () => {
    for (const extra of [{ user_id: id }, { store_id: id }, { role_code: 'MANAGER' }]) {
      expect(() => controller.updateRole(id, { ...extra, status: 'ACTIVE' })).toThrow(
        BadRequestException,
      );
    }
    expect(() => controller.updateRole(id, {})).toThrow(BadRequestException);
    expect(saveRole).not.toHaveBeenCalled();
    controller.updateRole(id, { status: 'DISABLED' });
    expect(saveRole).toHaveBeenCalledWith({ status: 'DISABLED' }, id);
  });
});

describe('member binding creation', () => {
  const input = {
    user_id: '00000000-0000-4000-8000-000000000001',
    store_id: '00000000-0000-4000-8000-000000000002',
    role_code: 'STAFF',
    status: 'ACTIVE',
  };
  const previous = {
    id: '00000000-0000-4000-8000-000000000003',
    userId: input.user_id,
    storeId: input.store_id,
    roleCode: input.role_code,
    status: 'DISABLED',
    userNameSnapshot: '旧姓名',
  };
  const uniqueConflict = new Prisma.PrismaClientKnownRequestError('duplicate', {
    code: 'P2002',
    clientVersion: 'test',
  });

  function setup() {
    const activeName = jest.fn().mockResolvedValue('新姓名');
    const store = { findUniqueOrThrow: jest.fn().mockResolvedValue({ id: input.store_id }) };
    const roles = {
      findFirst: jest.fn().mockResolvedValue(previous),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({
        ...previous,
        status: 'ACTIVE',
        userNameSnapshot: '新姓名',
      }),
      create: jest.fn(),
      count: jest.fn(),
    };
    const db = {
      $transaction: (work: () => Promise<unknown>) => work(),
      store,
      userStoreRole: roles,
    };
    const service = new MembersService(db as unknown as PrismaService, { activeName } as never);
    const controller = new MembersController(service, {} as never);
    const bind = (data = input) =>
      requestContext.run({ requestId: 'bind' }, () => {
        requestContext.setUser('admin', 'tenant');
        return controller.bind(data);
      });
    return { activeName, store, roles, bind };
  }

  it('reactivates only the matching disabled binding and refreshes its name', async () => {
    const { activeName, store, roles, bind } = setup();
    await expect(bind()).resolves.toEqual({
      ...input,
      id: previous.id,
      user_name_snapshot: '新姓名',
    });
    expect(roles.findFirst).toHaveBeenCalledWith({
      where: {
        tenantId: 'tenant',
        userId: input.user_id,
        storeId: input.store_id,
        roleCode: input.role_code,
        status: 'DISABLED',
      },
    });
    expect(activeName).toHaveBeenCalledWith(input.user_id);
    expect(store.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: input.store_id, status: 'ACTIVE', region: { status: 'ACTIVE' } },
    });
    expect(roles.updateMany).toHaveBeenCalledWith({
      where: previous,
      data: { status: 'ACTIVE', userNameSnapshot: '新姓名' },
    });
    expect(roles.findUniqueOrThrow).toHaveBeenCalledWith({ where: { id: previous.id } });
    expect(roles.create).not.toHaveBeenCalled();
  });

  it.each(['ACTIVE', 'DISABLED'])('preserves duplicate %s conflicts', async (status) => {
    const { roles, bind } = setup();
    roles.findFirst.mockResolvedValue(null);
    roles.create.mockRejectedValue(uniqueConflict);
    await expect(bind({ ...input, status })).rejects.toMatchObject({ status: 409 });
    if (status === 'DISABLED') expect(roles.findFirst).not.toHaveBeenCalled();
    expect(roles.updateMany).not.toHaveBeenCalled();
  });

  it('rejects reactivation after a concurrent binding change', async () => {
    const { roles, bind } = setup();
    roles.updateMany.mockResolvedValue({ count: 0 });
    await expect(bind()).rejects.toMatchObject({ status: 409 });
    expect(roles.create).not.toHaveBeenCalled();
  });

  it('rejects reactivation when the store already has an active manager', async () => {
    const { roles, bind } = setup();
    roles.findFirst.mockResolvedValue({ ...previous, roleCode: 'MANAGER' });
    roles.updateMany.mockRejectedValue(uniqueConflict);
    roles.count.mockResolvedValue(1);
    await expect(bind({ ...input, role_code: 'MANAGER' })).rejects.toMatchObject({
      status: 409,
      message: '该门店已有在职店长',
    });
    expect(roles.create).not.toHaveBeenCalled();
  });
});

describe('region creation', () => {
  it('numbers root siblings including disabled names and isolates other parents', async () => {
    const findMany = jest
      .fn()
      .mockResolvedValueOnce([{ name: '华北区' }])
      .mockResolvedValueOnce([]);
    const region = {
      findMany,
      findUniqueOrThrow: async () => ({ path: '/parent/' }),
      create: ({ data }: { data: object }) => Promise.resolve(data),
    };
    const service = new OrganizationService({
      $transaction: (work: () => Promise<unknown>) => work(),
      region,
    } as unknown as PrismaService);
    await requestContext.run({ requestId: 'create' }, async () => {
      requestContext.setUser('user', 'tenant');
      const input = { name: '华北区', status: 'ACTIVE' as const, sort_order: 0 };
      expect((await service.createRegion({ ...input, parent_id: null })).name).toBe('华北区（2）');
      expect((await service.createRegion({ ...input, parent_id: 'parent' })).name).toBe('华北区');
      expect(findMany.mock.calls.map(([args]) => args.where)).toEqual([
        { parentId: null },
        { parentId: 'parent' },
      ]);
    });
  });
});

describe('organization profile and explicit actions', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const region_id = '00000000-0000-4000-8000-000000000002';
  const service = { updateStore: jest.fn(), updateRegion: jest.fn() };
  const controller = new OrganizationController(service as unknown as OrganizationService);

  it('strips stale fields even on a complete store form', () => {
    const profile = { name: '门店', store_code: '001', lifecycle_stage: 'REGULAR' };
    controller.updateStore(id, { ...profile, id, status: 'ACTIVE', region_id });
    expect(service.updateStore).toHaveBeenCalledWith(id, profile);
    expect(() => controller.updateStore(id, { status: 'ACTIVE', region_id })).toThrow(
      BadRequestException,
    );
    expect(() => controller.updateRegion(id, { status: 'ACTIVE' })).toThrow(BadRequestException);
  });

  it('dedicated actions only allow their own field', () => {
    const status = 'DISABLED';
    controller.setStoreStatus(id, { status });
    controller.setRegionStatus(id, { status });
    controller.moveStore(id, { region_id });
    expect(service.updateStore).toHaveBeenCalledWith(id, { status });
    expect(service.updateRegion).toHaveBeenCalledWith(id, { status });
    expect(service.updateStore).toHaveBeenCalledWith(id, { region_id });
    expect(() => controller.moveStore(id, { status, region_id })).toThrow(BadRequestException);
    expect(() => controller.setStoreStatus(id, { status, name: 'changed' })).toThrow(
      BadRequestException,
    );
    expect(() => controller.setRegionStatus(id, { status, name: 'changed' })).toThrow(
      BadRequestException,
    );
  });
});
