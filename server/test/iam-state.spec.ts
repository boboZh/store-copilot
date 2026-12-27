import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IamCache } from '../src/infra/base-platform/iam-cache';
import { BffClient } from '../src/modules/auth/bff-client';
import { IamService } from '../src/modules/auth/iam.service';
const token = 'e30.e30.test';

const now = 1_800_000_000;
const mockIdentity = {
  sub: '01000000-0000-4000-8000-000000000001',
  tenant_id: '01000000-0000-4000-8000-000000000002',
  membership_id: '01000000-0000-4000-8000-000000000004',
  sid: '01000000-0000-4000-8000-000000000003',
  client_id: 'cli_00000000000040008000000000000001',
  iat: now,
  jti: 'test',
  aud: ['FORM'],
  client_type: 'WEB',
  exp: now + 300,
  account_token_version: 1,
  tenant_version: 1,
  membership_version: 1,
  entitlement_version: 1,
};

jest.mock('jose', () => ({
  createRemoteJWKSet: () => jest.fn(),
  jwtVerify: async () => ({ protectedHeader: { kid: 'test' }, payload: mockIdentity }),
}));

const active = { status: 'ACTIVE', version: 1 };
const session = {
  membershipId: mockIdentity.membership_id,
  status: 'ACTIVE',
  idleExpiresAt: now + 60,
  absoluteExpiresAt: now + 30,
};
const state = {
  account: active,
  tenant: active,
  membership: { ...active, membershipId: mockIdentity.membership_id },
  entitlement: { ...active, startsAt: now, expiresAt: null },
  session,
};
const unavailable = { code: 50003, details: { reason: 'AUTH_STATE_UNAVAILABLE' } };
const expectedFailure = { status: 503, ...unavailable };

function fixture(cachedSession: unknown) {
  const config = new ConfigService({
    IAM_JWKS_URL: 'https://iam.test/jwks',
    IAM_ISSUER: 'https://iam.test',
    IAM_PRODUCT_CODE: 'FORM',
    BFF_CLIENT_ID: mockIdentity.client_id,
    IAM_TIMEOUT_MS: 1000,
    IAM_REDIS_URL: '',
  });
  const cache = new IamCache(config);
  const cached = [state.account, state.tenant, state.membership, state.entitlement, cachedSession];
  jest.spyOn(cache, 'read').mockResolvedValue(cached);
  const recover = jest.fn().mockResolvedValue(state);
  return { iam: new IamService(config, cache, { recover }), recover };
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('IAM session deadlines', () => {
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(now * 1000);
  });

  it.each([
    [30, 60],
    [60, 30],
    [30, 30],
  ])('accepts future idle +%i and absolute +%i without recovery', async (idle, absolute) => {
    const { iam, recover } = fixture({
      ...session,
      idleExpiresAt: now + idle,
      absoluteExpiresAt: now + absolute,
    });
    await expect(iam.authenticate(token)).resolves.toMatchObject(mockIdentity);
    expect(recover).not.toHaveBeenCalled();
  });

  describe.each(['idleExpiresAt', 'absoluteExpiresAt'])('%s', (field) => {
    it.each([now, now - 1])('rejects an expired deadline of %i from either source', async (at) => {
      const expired = { ...session, [field]: at };
      const cached = fixture(expired);
      await expect(cached.iam.authenticate(token)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(cached.recover).not.toHaveBeenCalled();

      const { iam, recover } = fixture(null);
      recover.mockResolvedValue({ ...state, session: expired });
      await expect(iam.authenticate(token)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(recover).toHaveBeenCalledTimes(1);
    });

    it.each([undefined, -1, now + 0.5])('recovers an invalid deadline of %s', async (at) => {
      const invalid = { ...session, [field]: at };
      const { iam, recover } = fixture(invalid);
      await expect(iam.authenticate(token)).resolves.toMatchObject(mockIdentity);
      expect(recover).toHaveBeenCalledTimes(1);

      recover.mockResolvedValue({ ...state, session: invalid });
      await expect(iam.authenticate(token)).rejects.toMatchObject(expectedFailure);
    });
  });
});

describe('BFF remote /me', () => {
  const client = new BffClient(
    new ConfigService({
      BASE_PLATFORM_URL: 'https://iam.test',
      BFF_ME_URL: 'https://store.test/me',
      BFF_CLIENT_ID: mockIdentity.client_id,
      IAM_JWKS_URL: '',
    }),
    { authenticate: async () => mockIdentity } as never,
    {} as never,
  );

  it('preserves the authorization failure without forwarding upstream details', async () => {
    const body = { ...unavailable, details: { ...unavailable.details, extra: 'internal' } };
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(body, { status: 503 }));
    const result = client.me(token);
    await expect(result).rejects.toMatchObject(expectedFailure);
    await expect(result).rejects.toHaveProperty('details', unavailable.details);
  });

  it.each([
    Response.json(unavailable, { status: 500 }),
    Response.json({ ...unavailable, code: 50000 }, { status: 503 }),
    Response.json({ ...unavailable, details: { reason: 'OTHER' } }, { status: 503 }),
    new Response('not JSON', { status: 503 }),
  ])('keeps other upstream failures generic (case %#)', async (response) => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    await expect(client.me(token)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('keeps the same 503 generic outside /me', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(unavailable, { status: 503 }));
    await expect(client.logout(token)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
