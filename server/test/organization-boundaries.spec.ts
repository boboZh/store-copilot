import { BadRequestException, ExecutionContext } from '@nestjs/common';
import { requestContext } from '../src/common/context/request-context';
import { WebIdentity } from '../src/modules/organization/organization-admin';
import { OrganizationController } from '../src/modules/organization/organization.controller';
import { OrganizationService } from '../src/modules/organization/organization.service';

describe('management tenant binding', () => {
  const web = new WebIdentity(
    ...([
      { authenticate: async () => ({ sub: 'user', tenant_id: 'token-tenant' }) },
      { identity: async () => ({ sub: 'user', tenant_id: 'B' }) },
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
          response: { details: { reason: 'SESSION_CHANGED' } },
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
      await expect(
        authenticate({ 'x-expected-tenant-id': 'B', 'x-expected-user-id': 'user' }),
      ).resolves.toMatchObject({ tenant_id: 'B' });
    });
    await requestContext.run({ requestId: 'token' }, async () => {
      await expect(authenticate({ authorization: 'Bearer test' })).resolves.toMatchObject({
        tenant_id: 'token-tenant',
      });
    });
  });
});

describe('region parent is immutable', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const parent = '00000000-0000-4000-8000-000000000002';
  const update = jest.fn().mockResolvedValue({ id, parentId: parent });
  const controller = new OrganizationController({
    updateRegion: update,
  } as unknown as OrganizationService);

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

  it('allows edits without rewriting hierarchy', async () => {
    await controller.updateRegion(id, { name: 'new', sort_order: 1, status: 'ACTIVE' });
    const data = update.mock.lastCall[1];
    expect(data).toEqual({ name: 'new', sort_order: 1 });
    expect(data.status).toBeUndefined();
    expect(data).not.toHaveProperty('parentId');
    expect(data).not.toHaveProperty('path');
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
