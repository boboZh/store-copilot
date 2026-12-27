import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { BffController } from '../src/modules/auth/bff.controller';
import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { RedisService } from '../src/infra/redis/redis.service';
import { internalFailure, unavailable } from '../src/infra/base-platform/base-platform.client';
import { BffClient, ExpiredAccessToken, TokenPair } from '../src/modules/auth/bff-client';
import { BffSession } from '../src/modules/auth/bff-session';
import { TenantSwitchService } from '../src/modules/auth/tenant-switch.service';

const id = 'a'.repeat(43);

function sessionFixture() {
  const pair: TokenPair = {
    access_token: 'old',
    membership_id: 'old-membership',
    membership_version: 1,
    tenant_version: 1,
    account_token_version: 1,
    entitlement_version: 1,
    tenant_id: 'source',
    tenant_fallback: false,
    sub: 'user',
    sid: 'old-sid',
    client_id: 'web',
    refresh_token: 'r'.repeat(43),
    token_type: 'Bearer',
    expires_in: 600,
    expiresAt: Date.now() + 600_000,
  };
  const bff = {
    get: jest.fn().mockResolvedValue(JSON.stringify(pair)),
    replace: jest.fn().mockResolvedValue(true),
    del: jest.fn().mockResolvedValue(1),
    move: jest.fn().mockResolvedValue(1),
  };
  const iam = {
    refreshTimeoutMs: 8000,
    close: jest.fn().mockResolvedValue({ closed: true }),
    me: jest.fn().mockResolvedValue({ account_id: 'user', tenant_id: 'source' }),
    switchTenant: jest
      .fn()
      .mockResolvedValue({
        ...pair,
        access_token: 'new',
        tenant_id: 'target',
        membership_id: 'target-membership',
        sid: 'new-sid',
      }),
    refresh: jest.fn().mockResolvedValue({ ...pair, access_token: 'rotated' }),
    portalLogoutUrl: 'https://iam.test/logout',
    logout: jest.fn().mockResolvedValue(undefined),
  };
  const client = iam as unknown as BffClient;
  const session = new BffSession(
    { bff } as unknown as RedisService,
    client,
    new TenantSwitchService(client),
  );
  return { session, bff, iam, pair };
}

describe('BffSession logout', () => {
  it('uses the unexpired AT even just before expiration', async () => {
    const { session, bff, iam, pair } = sessionFixture();
    bff.get.mockResolvedValue(JSON.stringify({ ...pair, expiresAt: Date.now() + 10000 }));
    await session.logout(id);
    expect(iam.logout).toHaveBeenCalledWith('old');
    expect(iam.refresh).not.toHaveBeenCalled();
  });

  it('refreshes an expired AT only once even if the new AT is rejected', async () => {
    const { session, bff, iam, pair } = sessionFixture();
    bff.get.mockResolvedValue(JSON.stringify({ ...pair, expiresAt: 0 }));
    iam.logout.mockRejectedValue(new ExpiredAccessToken());
    await expect(session.logout(id)).rejects.toBeInstanceOf(ExpiredAccessToken);
    expect(iam.refresh).toHaveBeenCalledTimes(1);
    expect(iam.refresh).toHaveBeenCalledWith(pair.refresh_token);
    expect(iam.logout.mock.calls).toEqual([['rotated']]);
    expect(bff.del).toHaveBeenCalledWith('bff:session:' + id);
  });

  it('retries once on explicit TOKEN_EXPIRED and never switches session keys', async () => {
    const { session, bff, iam, pair } = sessionFixture();
    iam.logout.mockRejectedValueOnce(new ExpiredAccessToken());
    await session.logout(id);
    expect(iam.refresh.mock.calls).toEqual([[pair.refresh_token]]);
    expect(iam.logout.mock.calls).toEqual([['old'], ['rotated']]);
    expect(bff.get.mock.calls).toEqual([['bff:session:' + id], ['bff:session:' + id]]);
  });

  it('reuses a concurrent refresh and does not spend the RT again', async () => {
    const { session, bff, iam, pair } = sessionFixture();
    bff.get
      .mockResolvedValueOnce(JSON.stringify(pair))
      .mockResolvedValueOnce('refresh:' + (Date.now() + 10000) + ':other')
      .mockResolvedValueOnce(JSON.stringify({ ...pair, access_token: 'rotated' }));
    iam.logout.mockRejectedValueOnce(new ExpiredAccessToken());
    await session.logout(id);
    expect(iam.refresh).not.toHaveBeenCalled();
    expect(iam.logout.mock.calls).toEqual([['old'], ['rotated']]);
  });

  it('does not retry an unavailable or revoked session with a new login', async () => {
    const { session, iam } = sessionFixture();
    iam.logout.mockRejectedValue(new UnauthorizedException());
    await expect(session.logout(id)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(iam.refresh).not.toHaveBeenCalled();
    expect(iam.logout.mock.calls).toEqual([['old']]);
  });

  it('reports a conflict if a tenant switch moved the session between GET and DEL', async () => {
    const { session, bff, iam } = sessionFixture();
    bff.del.mockResolvedValueOnce(0);
    await expect(session.logout(id)).rejects.toBeInstanceOf(ConflictException);
    expect(iam.logout).toHaveBeenCalledWith('old');
  });

  it('preserves the original error when the session was already missing at GET', async () => {
    const { session, bff } = sessionFixture();
    bff.get.mockResolvedValueOnce(null);
    bff.del.mockResolvedValueOnce(0);
    await expect(session.logout(id)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(bff.del).toHaveBeenCalledWith('bff:session:' + id);
  });

  it('revokes the token before deleting the session', async () => {
    const { session, iam, bff } = sessionFixture();
    iam.logout.mockImplementationOnce(async () => {
      expect(bff.del).not.toHaveBeenCalled();
    });
    await session.logout(id);
    expect(iam.logout).toHaveBeenCalledWith('old');
  });
});

describe('BffSession tenant switch', () => {
  it('reports a conflict without deleting the refreshed source after target issuance', async () => {
    const { session, bff, iam } = sessionFixture();
    iam.me.mockResolvedValueOnce({ account_id: 'user', tenant_id: 'source' });
    iam.me.mockResolvedValueOnce({
      account_id: 'user',
      tenant_id: 'target',
      membership_id: 'target-membership',
    });
    bff.move.mockResolvedValueOnce(0);
    await expect(session.switchTenant(id, 'target')).rejects.toMatchObject({
      status: 503,
      response: { details: { reason: 'SWITCH_UNCONFIRMED' } },
    });
    expect(iam.switchTenant).toHaveBeenCalledTimes(1);
    expect(bff.move).toHaveBeenCalledTimes(1);
    expect(iam.close.mock.invocationCallOrder[0]).toBeLessThan(
      bff.move.mock.invocationCallOrder[0],
    );
    expect(bff.del).not.toHaveBeenCalled();
  });

  it.each([
    internalFailure({ status: 429, data: { request_id: 'trace' }, retryAfter: '8' }, true),
    unavailable({ request_id: 'trace', retry_after: 8, private: 'never forward' }),
  ])(
    'preserves retry metadata after issuance without replacing the source (%#)',
    async (failure) => {
      const { session, iam, bff } = sessionFixture();
      iam.me.mockResolvedValueOnce({ account_id: 'user', tenant_id: 'source' });
      iam.me.mockRejectedValueOnce(failure);
      await expect(session.switchTenant(id, 'target')).rejects.toMatchObject({
        status: 503,
        response: {
          code: 50003,
          details: { reason: 'SWITCH_UNCONFIRMED', request_id: 'trace', retry_after: 8 },
        },
      });
      expect(bff.move).not.toHaveBeenCalled();
      expect(iam.switchTenant).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['exchange', 'new profile'])('keeps a valid session on %s rejection', async (step) => {
    const { session, bff, iam } = sessionFixture();
    const failure = new UnauthorizedException();
    if (step === 'exchange') {
      iam.switchTenant.mockRejectedValueOnce(failure);
    } else {
      iam.me.mockResolvedValueOnce({ account_id: 'user', tenant_id: 'source' });
      iam.me.mockRejectedValueOnce(failure);
    }
    await expect(session.switchTenant(id, 'target')).rejects.toMatchObject({
      status: step === 'exchange' ? 403 : 503,
    });
    expect(iam.me).toHaveBeenCalledTimes(2);
    if (step === 'exchange') expect(iam.me).toHaveBeenLastCalledWith('old');
    expect(bff.move).not.toHaveBeenCalled();
  });

  it('propagates a failed recheck when the old session expired during exchange', async () => {
    const { session, iam } = sessionFixture();
    const expired = new UnauthorizedException('expired');
    iam.me.mockResolvedValueOnce({ account_id: 'user', tenant_id: 'source' });
    iam.me.mockRejectedValueOnce(expired);
    iam.switchTenant.mockRejectedValueOnce(new UnauthorizedException());
    await expect(session.switchTenant(id, 'target')).rejects.toBe(expired);
  });
});

describe('BFF browser logout', () => {
  it.each(['redis', 'iam', 'missing'])(
    'expires both cookies independently of %s',
    async (failure) => {
      const { session, bff, iam } = sessionFixture();
      if (failure === 'redis') bff.del.mockRejectedValueOnce(new Error('secret'));
      if (failure === 'iam') iam.logout.mockRejectedValueOnce(new Error('secret'));
      const controller = new BffController(iam as unknown as BffClient, session);
      const header = jest.fn();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const cookie = failure === 'missing' ? '' : '__Host-store-session=' + id;
        expect(
          await controller.logout(
            { headers: { cookie } } as FastifyRequest,
            { header } as unknown as FastifyReply,
          ),
        ).toEqual({ revoked: false, portal_logout_url: null });
        expect(header).toHaveBeenCalledWith('Set-Cookie', [
          '__Host-store-session=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0',
          '__Host-store-login=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0',
        ]);
        if (failure === 'iam') expect(bff.del).toHaveBeenCalledWith('bff:session:' + id);
        if (failure === 'missing') expect(bff.del).not.toHaveBeenCalled();
        else expect(warn).toHaveBeenCalledWith('管理端退出后未能确认服务端会话撤销');
      } finally {
        warn.mockRestore();
      }
    },
  );
});

describe('BFF remote /me context failures', () => {
  const client = new BffClient(
    new ConfigService({
      BASE_PLATFORM_URL: 'https://iam.test',
      BFF_ME_URL: 'https://store.test/me',
      BFF_CLIENT_ID: 'store-web',
    }),
    { authenticate: async () => ({}) } as never,
    {} as never,
  );

  afterEach(() => jest.restoreAllMocks());

  it.each([
    { status: 409, code: 10005, reason: 'SESSION_CHANGED' },
    { status: 409, code: 10005, reason: 'ROLE_CONTEXT_CHANGED' },
    { status: 503, code: 50003, reason: 'MEMBERSHIP_UNCONFIRMED' },
    { status: 503, code: 50003, reason: 'AUTH_STATE_UNAVAILABLE' },
  ])('preserves $reason with sanitized details', async ({ status, code, reason }) => {
    const body = {
      code,
      message: 'internal',
      requestId: 'trace-1',
      details: { reason, extra: 'internal', retry_after: 99 },
    };
    const response = Response.json(body, { status, headers: { 'Retry-After': '5' } });
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response);
    const result = client.me('current');
    await expect(result).rejects.toMatchObject({ status, code });
    await expect(result).rejects.not.toHaveProperty('message', 'internal');
    await expect(result).rejects.toHaveProperty('details', {
      reason,
      request_id: 'trace-1',
      retry_after: 5,
    });
  });

  it.each([
    { status: 409, code: 50003, reason: 'SESSION_CHANGED' },
    { status: 503, code: 10005, reason: 'ROLE_CONTEXT_CHANGED' },
    { status: 409, code: 10005, reason: 'REVISION_CONFLICT' },
    { status: 503, code: 50000, reason: 'MEMBERSHIP_UNCONFIRMED' },
    { status: 500, code: 50003, reason: 'MEMBERSHIP_UNCONFIRMED' },
  ])('keeps mismatched /me failures generic (%j)', async ({ status, code, reason }) => {
    const response = Response.json({ code, details: { reason } }, { status });
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response);
    const result = client.me('current');
    await expect(result).rejects.toMatchObject({ status: 503 });
    await expect(result).rejects.not.toHaveProperty('response.code');
  });

  it('does not map a Store conflict on an IAM endpoint', async () => {
    const body = { code: 10005, details: { reason: 'SESSION_CHANGED' } };
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(body, { status: 409 }));
    await expect(client.logout('current')).rejects.toMatchObject({ status: 503 });
  });
});

describe('IAM logout contract', () => {
  const client = new BffClient(
    new ConfigService({
      BASE_PLATFORM_URL: 'https://iam.test',
      IAM_ISSUER: 'https://portal.test/tenant/',
      BFF_CLIENT_ID: 'store-web',
      BFF_CLIENT_SECRET: 'test-only',
      BFF_SCOPE: 'openid',
      IAM_JWKS_URL: 'https://iam.test/.well-known/jwks.json',
      BFF_ORIGIN: 'https://store.test',
      BFF_ME_URL: 'https://store.test/me',
      app: { apiPrefix: 'api/v1' },
    }),
    {} as never,
    {} as never,
  );
  const reply = () => ({
    header: jest.fn().mockReturnThis(),
    redirect: jest.fn(),
  });
  it('only accepts the IAM logout contract 204 and sends the current bearer', async () => {
    const call = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    try {
      await client.logout('current');
      expect(call).toHaveBeenCalledWith(
        'https://iam.test/api/auth/logout',
        expect.objectContaining({
          method: 'POST',
          headers: { Authorization: 'Bearer current' },
        }),
      );
      expect(call.mock.calls[0][1]?.body).toBeUndefined();
      await expect(client.logout('current')).rejects.toMatchObject({ status: 502 });
    } finally {
      call.mockRestore();
    }
  });
  it('uses the issuer logout page with no query or redirect parameters', () => {
    expect(client.portalLogoutUrl).toBe('https://portal.test/tenant/logout');
  });
  it('only identifies an explicit 401 TOKEN_EXPIRED as refreshable', async () => {
    const call = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ code: 'TOKEN_EXPIRED' }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ code: 'SESSION_REVOKED' }, { status: 401 }));
    try {
      await expect(client.logout('old')).rejects.toBeInstanceOf(ExpiredAccessToken);
      await expect(client.logout('old')).rejects.not.toBeInstanceOf(ExpiredAccessToken);
      expect(call).toHaveBeenCalledTimes(2);
    } finally {
      call.mockRestore();
    }
  });
  it('starts SSO without prompt or a logout callback', async () => {
    const controller = new BffController(client, { begin: jest.fn() } as unknown as BffSession);
    const response = reply();
    await controller.start(response as unknown as FastifyReply);
    const url = new URL(response.redirect.mock.calls[0][0]);
    expect(url.pathname).toBe('/oauth2/authorize');
    expect(url.searchParams.has('prompt')).toBe(false);
    expect(url.searchParams.get('scope')).toBe('openid');
    expect(url.searchParams.get('nonce')).toMatch(/^[\w-]{43}$/);
    expect(url.searchParams.get('nonce')).not.toEqual(url.searchParams.get('state'));
    expect(url.searchParams.get('redirect_uri')).toBe('https://store.test/api/v1/bff/callback');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });
  it.each([true, false])(
    'only establishes the session on successful exchange (%s)',
    async (success) => {
      const login = success
        ? jest.fn().mockResolvedValue({ id, fallback: false })
        : jest.fn().mockRejectedValue(new Error());
      const controller = new BffController(client, { login } as unknown as BffSession);
      const response = reply();
      await controller.callback(
        {
          headers: { cookie: '__Host-store-login-' + id + '=' + id },
          query: { state: id, code: 'test' },
        } as unknown as FastifyRequest,
        response as unknown as FastifyReply,
      );
      const cookies = response.header.mock.calls.flatMap(([, value]) => value);
      expect(cookies.some((value: string) => value.startsWith('__Host-store-session='))).toBe(
        success,
      );
    },
  );
});

describe('V1 refresh and context continuity', () => {
  it.each([
    { membership_id: 'other' },
    { membership_version: 2 },
    { account_token_version: 2 },
    { entitlement_version: 2 },
    { tenant_version: 2 },
    { tenant_id: 'other' },
    { sid: 'new' },
    { sub: 'other' },
    { client_id: 'other' },
    { tenant_fallback: true },
  ])('never publishes a mismatched rotation %j', async (change) => {
    const { session, iam, bff, pair } = sessionFixture();
    bff.get.mockResolvedValue(JSON.stringify({ ...pair, expiresAt: 0 }));
    iam.refresh.mockResolvedValue({ ...pair, ...change });
    await expect(session.profile(id)).rejects.toMatchObject({ status: 401 });
    expect(bff.replace).toHaveBeenCalledTimes(1);
    expect(iam.me).not.toHaveBeenCalled();
  });
  it('re-reads and retries once only on explicit access token expiry', async () => {
    const { session, iam } = sessionFixture();
    iam.me.mockRejectedValueOnce(new ExpiredAccessToken());
    await session.profile(id);
    expect(iam.refresh).toHaveBeenCalledTimes(1);
    expect(iam.me.mock.calls).toEqual([['old'], ['rotated']]);
  });
  it('consumes a matching OAuth error exactly once, leaving unrelated states alone', async () => {
    const { session, bff, iam } = sessionFixture();
    const consume = jest
      .fn()
      .mockResolvedValueOnce(JSON.stringify({ verifier: 'v', loginNonce: 'n', returnTo: '/' }))
      .mockResolvedValue(null);
    Object.assign(bff, { consume });
    const controller = new BffController(iam as unknown as BffClient, session);
    Object.assign(iam, { origin: 'https://store.test' });
    const reply = {
      header: jest.fn().mockReturnThis(),
      redirect: jest.fn(),
    } as unknown as FastifyReply;
    const callback = (state: string) =>
      controller.callback(
        {
          query: { state, error: 'access_denied' },
          headers: { cookie: '__Host-store-login-' + id + '=' + id },
        } as unknown as FastifyRequest,
        reply,
      );
    await callback('z'.repeat(43));
    expect(consume).not.toHaveBeenCalled();
    await callback(id);
    expect(consume).toHaveBeenCalledWith('bff:login:' + id);
    await expect(session.login(id, 'code')).rejects.toMatchObject({ status: 401 });
  });
});
