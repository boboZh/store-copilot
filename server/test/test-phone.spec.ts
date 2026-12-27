import { randomUUID } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BusinessException } from '../src/common/exceptions/business.exception';
import { ErrorCode } from '../src/common/exceptions/error-code.enum';
import { MockBasePlatformClient } from '../src/infra/base-platform/base-platform.client';
import { IamService } from '../src/modules/auth/iam.service';
import { RoleSessions } from '../src/modules/auth/role-session';
import { TestPhoneController } from '../src/modules/auth/test-phone.controller';

const phone = '13000000000';

function controllerWithFirstFailure(error: Error) {
  const account = randomUUID();
  const fixtures = ['unavailable', 'valid'].map((name) => ({
    account_id: account,
    membership_id: randomUUID(),
    membership_version: 1,
    tenant_id: randomUUID(),
    tenant_name: name,
    phone,
    scope: 'test',
    access_token: name,
    refresh_token: 'x'.repeat(43),
  }));
  const authenticate = jest.fn(async (token: string) => ({
    client_type: 'WECHAT_MINI',
    sub: account,
    membership_id: fixtures.find((row) => row.access_token === token)?.membership_id,
    membership_version: 1,
    tenant_id: fixtures.find((row) => row.access_token === token)?.tenant_id,
    exp: Math.floor(Date.now() / 1000) + 60,
  }));
  const load = jest.fn().mockRejectedValueOnce(error).mockResolvedValue({});
  return new TestPhoneController(
    new ConfigService({ NODE_ENV: 'test', IAM_TEST_PHONE_ENABLED: true }),
    new MockBasePlatformClient(JSON.stringify(fixtures)),
    { authenticate } as unknown as IamService,
    { load } as unknown as RoleSessions,
  );
}

it('keeps valid tenants when a supervisor has no store scope', async () => {
  const denied = new BusinessException(ErrorCode.STORE_SCOPE_DENIED, 'no stores', 403);
  await expect(controllerWithFirstFailure(denied).login({ phone })).resolves.toMatchObject({
    status: 'SUCCESS',
    access_token: 'valid',
  });
});

it('propagates unrelated profile failures', async () => {
  const failure = new BusinessException(ErrorCode.DATABASE_ERROR, 'unavailable', 503);
  await expect(controllerWithFirstFailure(failure).login({ phone })).rejects.toBe(failure);
});

describe('test phone token expiry during profile checks', () => {
  function setup(lifetimes: number[]) {
    const account = randomUUID();
    const fixtures = lifetimes.map((_, i) => ({
      account_id: account,
      membership_id: randomUUID(),
      membership_version: 1,
      tenant_id: randomUUID(),
      tenant_name: 'tenant-' + i,
      phone,
      scope: 'test',
      access_token: String(i),
      refresh_token: 'x'.repeat(43),
    }));
    const start = Math.floor(Date.now() / 1000);
    const authenticate = jest.fn(async (token: string) => ({
      client_type: 'WECHAT_MINI',
      sub: account,
      membership_id: fixtures[Number(token)].membership_id,
      membership_version: 1,
      tenant_id: fixtures[Number(token)].tenant_id,
      exp: start + lifetimes[Number(token)],
    }));
    const load = jest.fn(async () => {
      jest.advanceTimersByTime(1000);
    });
    const controller = new TestPhoneController(
      new ConfigService({ NODE_ENV: 'test', IAM_TEST_PHONE_ENABLED: true }),
      new MockBasePlatformClient(JSON.stringify(fixtures)),
      { authenticate } as unknown as IamService,
      { load } as unknown as RoleSessions,
    );
    return { controller, fixtures };
  }

  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('omits expired tokens from tenant selection', async () => {
    const { controller } = setup([2, 10, 20]);
    await expect(controller.login({ phone })).resolves.toMatchObject({
      status: 'TENANT_SELECTION_REQUIRED',
      tenants: [{ tenant_name: 'tenant-1' }, { tenant_name: 'tenant-2' }],
    });
  });

  it('returns the only remaining token with its current lifetime', async () => {
    const { controller } = setup([2, 10]);
    await expect(controller.login({ phone })).resolves.toMatchObject({
      status: 'SUCCESS',
      access_token: '1',
      expires_in: 8,
    });
  });

  it('rejects a selected tenant whose token expires during the check', async () => {
    const { controller, fixtures } = setup([1]);
    const tenant_id = fixtures[0].tenant_id;
    await expect(controller.login({ phone, tenant_id })).rejects.toBeInstanceOf(ForbiddenException);
  });
});
