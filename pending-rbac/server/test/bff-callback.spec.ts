import { HttpException, Logger } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { internalFailure } from '../src/infra/base-platform/base-platform.client';
import { RedisService } from '../src/infra/redis/redis.service';
import { BffClient } from '../src/modules/auth/bff-client';
import { BffSession } from '../src/modules/auth/bff-session';
import { BffController } from '../src/modules/auth/bff.controller';
import { TenantSwitchService } from '../src/modules/auth/tenant-switch.service';

const state = 's'.repeat(43);
const origin = 'https://store.test';
const login = origin + '/login?error=';
const now = 1_800_000_000_000;

function fixture() {
  jest.spyOn(Date, 'now').mockReturnValue(now);
  const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  const consume = jest
    .fn()
    .mockResolvedValueOnce(
      JSON.stringify({ verifier: 'secret', loginNonce: 'nonce', returnTo: '/', invited: true }),
    )
    .mockResolvedValue(null);
  const exchange = jest.fn().mockResolvedValue({ access_token: 'secret-token' });
  const me = jest.fn();
  const client = { exchange, me, origin } as unknown as BffClient;
  const sessions = new BffSession(
    { bff: { consume } } as unknown as RedisService,
    client,
    new TenantSwitchService(client),
  );
  const controller = new BffController(client, sessions);
  const reply = { header: jest.fn(), redirect: jest.fn() };
  const callback = (query: object = { state, code: 'secret-code' }) =>
    controller.callback(
      {
        id: 'local-123',
        headers: { cookie: '__Host-store-login-' + state + '=' + state },
        query,
      } as unknown as FastifyRequest,
      reply as unknown as FastifyReply,
    );
  return { callback, exchange, me, consume, reply, warn };
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('BFF login callback failures', () => {
  it.each([
    [503, 'INVALID_CLIENT', 'client'],
    [403, 'PRODUCT_NOT_SUBSCRIBED', 'subscription'],
    [403, 'NO_AVAILABLE_TENANT', 'tenant'],
    [403, 'ACCESS_DENIED', 'denied'],
    [403, 'LOCAL_USER_NOT_AUTHORIZED', 'denied'],
    [401, 'INVALID_CLIENT', 'sso'],
    [502, 'UNKNOWN', 'service'],
  ] as const)(
    'maps only trusted status and reason pairs (%s, %s)',
    async (status, reason, page) => {
      const { callback, exchange, reply, warn } = fixture();
      const details = { reason, request_id: 'iam_123', access_token: 'secret-token' };
      exchange.mockRejectedValue(new HttpException({ message: 'secret', details }, status));
      await callback();
      expect(reply.redirect.mock.calls).toEqual([[login + page]]);
      expect(reply.header).toHaveBeenCalledTimes(1);
      expect(reply.header).toHaveBeenCalledWith('Set-Cookie', expect.stringContaining('Max-Age=0'));
      expect(warn.mock.calls).toEqual([
        [
          {
            event: 'bff_login_failed',
            category: page,
            requestId: 'local-123',
            upstreamRequestId: 'iam_123',
          },
        ],
      ]);
    },
  );

  it.each([429, 503])('honors a %i delay without retrying the exchange', async (status) => {
    const { callback, exchange, reply } = fixture();
    const details = { reason: 'AUTH_STATE_UNAVAILABLE', retry_after: 5 };
    exchange.mockRejectedValue(new HttpException({ details }, status));
    await callback();
    const category = status === 429 ? 'limited' : 'service';
    expect(reply.redirect).toHaveBeenCalledWith(login + category + '&retry_until=' + (now + 5000));
    await callback();
    expect(reply.redirect).toHaveBeenLastCalledWith(login + 'sso');
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it('honors a provisioning limit without issuing a session', async () => {
    const { callback, me, reply } = fixture();
    me.mockRejectedValue(internalFailure({ status: 429, data: {}, retryAfter: '7' }));
    await callback();
    expect(me).toHaveBeenCalledWith('secret-token', true);
    expect(reply.redirect).toHaveBeenCalledWith(login + 'limited&retry_until=' + (now + 7000));
    expect(reply.header).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['secret-code', -1],
    [state, 1.5],
    ['bad\nsecret', 1_000_000_000],
    ['bad&code=secret', '4'],
  ] as const)(
    'drops unsafe correlation IDs and invalid delays (%#)',
    async (request_id, retry_after) => {
      const { callback, exchange, reply, warn } = fixture();
      const details = { request_id, retry_after, reason: 'UNKNOWN&code=secret' };
      exchange.mockRejectedValue(new HttpException({ details }, 429));
      await callback();
      expect(reply.redirect.mock.calls).toEqual([[login + 'limited']]);
      expect(warn.mock.calls[0][0].upstreamRequestId).toBeUndefined();
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
    },
  );

  it('does not use error details from the callback URL or consume a mismatched state', async () => {
    const { callback, consume, exchange, reply, warn } = fixture();
    await callback({ state: 'x'.repeat(43), error: 'invalid_client', retry_after: 20 });
    expect(consume).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    await callback({ state, code: 'secret-code', error: 'invalid_client', retry_after: 20 });
    expect(exchange).not.toHaveBeenCalled();
    expect(reply.redirect.mock.calls).toEqual([[login + 'sso'], [login + 'sso']]);
  });
});
