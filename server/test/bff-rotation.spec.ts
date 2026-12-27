import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { BffClient } from '../src/modules/auth/bff-client';
import { BffSession } from '../src/modules/auth/bff-session';
import { TenantSwitchService } from '../src/modules/auth/tenant-switch.service';

const id = 'x'.repeat(43);
const identity = {
  sub: randomUUID(),
  membership_id: randomUUID(),
  membership_version: 1,
  account_token_version: 1,
  tenant_version: 1,
  entitlement_version: 1,
  sid: randomUUID(),
  client_id: 'store-web',
  tenant_id: randomUUID(),
};
const tokens = {
  access_token: 'next',
  membership_id: identity.membership_id,
  membership_version: 1,
  refresh_token: 'next-rt',
  token_type: 'Bearer',
  expires_in: 600,
  tenant_id: identity.tenant_id,
  tenant_fallback: false,
};
const candidates = {
  account_id: identity.sub,
  tenant_id: identity.tenant_id,
  tenants: [{ tenant_id: identity.tenant_id, tenant_name: '示例企业' }],
};
const account = { ...candidates, display_name: '测试用户', password_set: true };

function fixture(expired = false, timeout = 3000) {
  const config = new ConfigService({
    BASE_PLATFORM_URL: 'https://iam.test',
    BFF_CLIENT_ID: identity.client_id,
    BFF_CLIENT_SECRET: 'test',
    BFF_ORIGIN: 'https://store.test',
    IAM_TIMEOUT_MS: timeout,
    app: { apiPrefix: 'api/v1' },
  });
  const verified = { ...identity, exp: Math.floor(Date.now() / 1000) + 600 };
  const verifyAccess = jest.fn().mockResolvedValue(verified);
  const verifyIdToken = jest.fn();
  const client = new BffClient(config, { verifyAccess, verifyIdToken } as never, {} as never);
  const original = JSON.stringify({
    ...tokens,
    ...identity,
    access_token: 'old',
    refresh_token: 'old-rt',
    expiresAt: expired ? 0 : Date.now() + 600000,
  });
  let raw: string | null = original;
  const bff = {
    get: jest.fn(async () => raw),
    replace: jest.fn(async (_key: string, previous: string, value: string) => {
      if (previous !== raw) return false;
      raw = value;
      return true;
    }),
    del: jest.fn(async () => {
      raw = null;
      return 1;
    }),
  };
  const session = new BffSession({ bff } as never, client, new TenantSwitchService(client));
  const send = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'));
  return { client, session, bff, original, send, verifyAccess, verified, verifyIdToken };
}

afterEach(() => {
  jest.restoreAllMocks();
});

it('retains a session after an interrupted or malformed tenant list', async () => {
  const { session, bff, send } = fixture();
  const interrupted = new Response();
  jest.spyOn(interrupted, 'json').mockRejectedValue(new Error('stream closed'));
  send
    .mockResolvedValueOnce(interrupted)
    .mockResolvedValueOnce(Response.json({ ...account, tenants: [{}] }))
    .mockResolvedValueOnce(Response.json(account));
  await expect(session.candidates(id)).rejects.toMatchObject({ status: 502 });
  await expect(session.candidates(id)).rejects.toMatchObject({ status: 502 });
  await expect(session.candidates(id)).resolves.toEqual(candidates);
  expect(bff.del).not.toHaveBeenCalled();
  expect(bff.replace).not.toHaveBeenCalled();
});

it('counts tenant names by Unicode code points and retains the session on invalid lengths', async () => {
  const { session, bff, send } = fixture();
  const name = '店'.repeat(99) + '𠮷';
  const list = (tenant_name: string) => [{ tenant_id: identity.tenant_id, tenant_name }];
  send.mockResolvedValueOnce(Response.json({ ...account, tenants: list(name) }));
  await expect(session.candidates(id)).resolves.toEqual({ ...candidates, tenants: list(name) });
  for (const value of [name + '店', ' '.repeat(100), name + ' ']) {
    send.mockResolvedValueOnce(Response.json({ ...account, tenants: list(value) }));
    await expect(session.candidates(id)).rejects.toMatchObject({ status: 502 });
  }
  expect(bff.del).not.toHaveBeenCalled();
});

it.each(['account_id', 'tenant_id'])('rejects a valid list for another %s', async (field) => {
  const { session, bff, send, original } = fixture();
  send.mockResolvedValueOnce(Response.json({ ...account, [field]: randomUUID() }));
  await expect(session.candidates(id)).rejects.toMatchObject({ status: 401 });
  expect(bff.del).toHaveBeenCalledWith('bff:session:' + id, original);
});

it('distinguishes invalid_client and retains the sanitized request metadata', async () => {
  const { client, send } = fixture();
  send.mockResolvedValueOnce(
    Response.json(
      { error: 'invalid_client', code: 'INVALID_CREDENTIALS', request_id: 'ref-123' },
      { status: 401, headers: { 'Retry-After': '10' } },
    ),
  );
  await expect(client.exchange('code', 'verifier', 'nonce')).rejects.toMatchObject({
    status: 503,
    response: { details: { reason: 'INVALID_CLIENT', request_id: 'ref-123', retry_after: 10 } },
  });
});

it.each([
  { extra: true },
  { id_token: null },
  { id_token: '' },
  { id_token: 123 },
  { expires_in: Number.MAX_SAFE_INTEGER + 1 },
  { scope: 'openid tenant' },
  { tenant_fallback: true },
])('never publishes an invalid refresh response %j', async (change) => {
  const { session, bff, send, verifyAccess } = fixture(true);
  send.mockResolvedValueOnce(Response.json({ ...tokens, ...change }));
  await expect(session.candidates(id)).rejects.toMatchObject({ status: 502 });
  expect(verifyAccess).not.toHaveBeenCalled();
  expect(bff.replace).toHaveBeenCalledTimes(1);
  expect(await bff.get()).toBeNull();
});

it('checks the ID token rules for exchange, refresh and switch', async () => {
  const { client, send, verifyIdToken } = fixture();
  const oidc = { ...tokens, id_token: 'id-token', scope: 'openid' };
  send
    .mockResolvedValueOnce(Response.json(tokens))
    .mockResolvedValueOnce(Response.json({ ...oidc, extra: true }))
    .mockResolvedValueOnce(Response.json({ ...oidc, tenant_fallback: true }))
    .mockResolvedValueOnce(Response.json(oidc))
    .mockResolvedValueOnce(Response.json(oidc));
  const exchange = () => client.exchange('code', 'verifier', 'nonce');
  await expect(exchange()).rejects.toMatchObject({ status: 502 });
  await expect(exchange()).rejects.toMatchObject({ status: 502 });
  await expect(exchange()).resolves.not.toHaveProperty('id_token');
  await expect(client.refresh('old-rt')).resolves.not.toHaveProperty('id_token');
  await expect(client.switchTenant('old', identity.tenant_id)).rejects.toMatchObject({
    status: 503,
    response: { details: { reason: 'SWITCH_UNCONFIRMED' } },
  });
  expect(verifyIdToken).toHaveBeenCalledTimes(1);
  expect(verifyIdToken).toHaveBeenCalledWith('id-token', identity.client_id, identity.sub, 'nonce');
});

it('never resubmits the RT when the refresh transaction may have committed', async () => {
  const { session, bff, send } = fixture(true);
  send.mockResolvedValueOnce(Response.json({ code: 'AUTH_STATE_UNAVAILABLE' }, { status: 503 }));
  await expect(session.candidates(id)).rejects.toMatchObject({
    status: 503,
    details: { reason: 'AUTH_STATE_UNAVAILABLE' },
  });
  expect(await bff.get()).toBeNull();
  await expect(session.candidates(id)).rejects.toMatchObject({ status: 401 });
  expect(send).toHaveBeenCalledTimes(1);
});

it('keeps the new credentials when only a resource returns 503 after rotation', async () => {
  const { session, send } = fixture(true);
  send
    .mockResolvedValueOnce(Response.json(tokens))
    .mockResolvedValueOnce(Response.json({ code: 'AUTH_STATE_UNAVAILABLE' }, { status: 503 }))
    .mockResolvedValueOnce(Response.json(account));
  await expect(session.candidates(id)).rejects.toMatchObject({ status: 503 });
  await expect(session.candidates(id)).resolves.toEqual(candidates);
  expect(send).toHaveBeenCalledTimes(3);
  for (const [, request] of send.mock.calls.slice(1)) {
    expect(request?.headers).toEqual({ Authorization: 'Bearer next' });
  }
});

it.each([
  { status: 429, body: { code: 'RATE_LIMITED' }, expected: 429 },
  { status: 400, body: { error: 'invalid_grant', code: 'PRODUCT_NOT_SUBSCRIBED' }, expected: 403 },
])('restores the unspent RT on an explicit refusal %j', async ({ status, body, expected }) => {
  const { session, bff, original, send } = fixture(true);
  send.mockResolvedValueOnce(Response.json(body, { status }));
  await expect(session.candidates(id)).rejects.toMatchObject({ status: expected });
  expect(await bff.get()).toEqual(original);
  expect(send).toHaveBeenCalledTimes(1);
});

it('shares a 4.5s token request followed by 2.5s of cold key verification', async () => {
  const { session, send, verifyAccess, verified, bff } = fixture(true);
  const start = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
  send
    .mockImplementationOnce(async () => {
      clock.mockReturnValue(start + 4500);
      return Response.json(tokens);
    })
    .mockResolvedValueOnce(Response.json(account))
    .mockResolvedValueOnce(Response.json(account));
  let finish!: () => void;
  const verifying = new Promise<void>((resolve) => {
    finish = resolve;
  });
  verifyAccess.mockImplementationOnce(async () => {
    await verifying;
    return verified;
  });
  const owner = session.candidates(id);
  await new Promise((resolve) => setImmediate(resolve));
  expect(verifyAccess).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(start + 6700);
  const joined = Promise.all([owner, session.candidates(id)]);
  clock.mockReturnValue(start + 7000);
  finish();
  await expect(joined).resolves.toEqual([candidates, candidates]);
  expect(send).toHaveBeenCalledTimes(3);
  expect(bff.replace).toHaveBeenCalledTimes(2);
  expect(bff.del).not.toHaveBeenCalled();
});

it('bounds waiter time separately from the owner budget and retires a crashed claim', async () => {
  const { session, send, bff } = fixture(true, 20000);
  const start = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
  // Replay the Redis state another worker sees if the owner dies after claiming the RT.
  await expect(session.candidates(id)).rejects.toMatchObject({ status: 503 });
  const marker = bff.replace.mock.calls[0][2];
  expect(marker).toMatch(/^refresh:/);
  const expiry = Number(marker.split(':')[1]);
  expect(expiry - start).toBeGreaterThan(25000);
  bff.get.mockResolvedValue(marker);
  clock.mockReturnValue(start + 7000);
  const waiter = session.candidates(id);
  clock.mockReturnValue(start + 18000);
  await expect(waiter).rejects.toMatchObject({ status: 503 });
  expect(bff.del).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(expiry + 1);
  await expect(session.candidates(id)).rejects.toMatchObject({ status: 401 });
  expect(send).toHaveBeenCalledTimes(1);
  expect(bff.replace).toHaveBeenCalledTimes(1);
});
