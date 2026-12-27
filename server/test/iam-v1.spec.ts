import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { exportJWK, generateKeyPair, SignJWT, KeyLike } from 'jose';
import { IamService } from '../src/modules/auth/iam.service';
import { BffClient } from '../src/modules/auth/bff-client';
import { MemberDirectory } from '../src/modules/members/member-directory';
import { requestContext } from '../src/common/context/request-context';
import { validateEnv } from '../src/config/env.schema';
import { checkMiniEndpoint } from '../src/config/check-iam';
import { internalFailure } from '../src/infra/base-platform/base-platform.client';

const sub = randomUUID(),
  tenant = randomUUID(),
  membership_id = randomUUID(),
  sid = randomUUID(),
  web = 'cli_00000000000040008000000000000001',
  mini = 'cli_00000000000040008000000000000002';
const issuer = 'https://iam.test',
  now = Math.floor(Date.now() / 1000);
const claims = {
  iss: issuer,
  sub,
  sid,
  tenant_id: tenant,
  membership_id,
  iat: now,
  exp: now + 600,
  jti: randomUUID(),
  aud: ['FORM'],
  client_id: web,
  client_type: 'WEB',
  account_token_version: 1,
  tenant_version: 1,
  membership_version: 1,
  entitlement_version: 1,
};
const active = { version: 1, status: 'ACTIVE' };
const full = {
  account: active,
  tenant: active,
  membership: { ...active, membershipId: membership_id },
  entitlement: { ...active, startsAt: now, expiresAt: null },
  session: {
    membershipId: membership_id,
    status: 'ACTIVE',
    idleExpiresAt: now + 600,
    absoluteExpiresAt: now + 900,
  },
};
const failure = (status: number, reason: string) => ({ status, response: { details: { reason } } });
let privateKey: KeyLike;
let config: ConfigService;
const server = createServer();
let keyRequests = 0;
let keyStatus = 200;
let rotatedKey: Record<string, unknown> | undefined;
beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  const key = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' };
  server.on('request', (_, res) => {
    keyRequests++;
    res.statusCode = keyStatus;
    res.end(JSON.stringify({ keys: rotatedKey ? [key, rotatedKey] : [key] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  config = new ConfigService({
    IAM_ISSUER: issuer,
    IAM_PRODUCT_CODE: 'FORM',
    IAM_TIMEOUT_MS: 2000,
    IAM_JWKS_URL: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/keys',
    BFF_CLIENT_ID: web,
    IAM_MINI_CLIENT_ID: mini,
    BFF_CLIENT_SECRET: 'test',
    BASE_PLATFORM_URL: issuer,
    BFF_ORIGIN: 'https://store.test',
    app: { apiPrefix: 'api/v1' },
  });
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
afterEach(() => {
  jest.restoreAllMocks();
});
function sign(fields: Record<string, unknown>, kid = 'k1') {
  return new SignJWT(fields).setProtectedHeader({ kid, alg: 'RS256' }).sign(privateKey);
}
function setup(cached: unknown[] = Object.values(full)) {
  const recover = jest.fn().mockResolvedValue(full);
  const read = jest.fn().mockResolvedValue(cached);
  const iam = new IamService(config, { read } as never, { recover });
  const client = new BffClient(config, iam, {} as never);
  return { iam, client, recover, read };
}

it('verifies the two registered clients and rejects incorrect raw claim types and tenant versions', async () => {
  const { iam, read } = setup();
  await expect(iam.authenticate(await sign(claims), web)).resolves.toMatchObject({ sub });
  const wechat = { ...claims, client_id: mini, client_type: 'WECHAT_MINI' };
  await expect(iam.authenticate(await sign(wechat))).resolves.toMatchObject({ sub });
  await expect(iam.authenticate(await sign(wechat), web)).rejects.toMatchObject({ status: 401 });
  for (const bad of [
    { aud: 'FORM' },
    { aud: ['FORM', 'OTHER'] },
    { aud: ['OTHER'] },
    { jti: '' },
    { iat: now + 90 },
    { iat: undefined },
    { nbf: now + 60 },
    { client_id: 'other' },
    { client_type: 'WX_MINI' },
    { tenant_version: 0 },
    { membership_version: 1.2 },
    { membership_id: undefined },
    { membership_id: 'invalid' },
    { iss: 'https://other.test' },
  ]) {
    await expect(iam.authenticate(await sign({ ...claims, ...bad }))).rejects.toMatchObject({
      status: 401,
    });
  }
  await expect(iam.authenticate(await sign(claims, ''))).rejects.toMatchObject({ status: 401 });
  expect(read).toHaveBeenCalledTimes(2);
});

it('checks BLOCKED before REVOKED before missing keys without overwriting either', async () => {
  const { iam, recover, read } = setup([
    null,
    { status: 'BLOCKED', operationId: randomUUID() },
    null,
    null,
    { status: 'REVOKED' },
  ]);
  const at = await sign(claims);
  await expect(iam.authenticate(at)).rejects.toMatchObject(failure(503, 'AUTH_STATE_UNAVAILABLE'));
  read.mockResolvedValue([null, null, null, null, { status: 'REVOKED' }]);
  await expect(iam.authenticate(at)).rejects.toMatchObject(failure(401, 'SESSION_REVOKED'));
  expect(recover).not.toHaveBeenCalled();
});
it('coalesces 20 same-key recoveries, rechecks each version and forgets the result', async () => {
  const { iam, recover, read } = setup([]);
  const at = await sign(claims),
    stale = await sign({ ...claims, membership_version: 2 });
  let finish!: (v: unknown) => void;
  recover.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const reads = Array.from({ length: 20 }, (_, i) => iam.authenticate(i ? at : stale));
  const all = Promise.allSettled(reads);
  for (let i = 0; i < 200 && read.mock.calls.length < 20; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(read).toHaveBeenCalledTimes(20);
  expect(recover).toHaveBeenCalledTimes(1);
  await iam.authenticate(await sign({ ...claims, sid: randomUUID() }));
  finish(full);
  const result = await all;
  expect(result.filter((row) => row.status === 'fulfilled')).toHaveLength(19);
  expect(result[0]).toMatchObject({
    status: 'rejected',
    reason: failure(401, 'MEMBERSHIP_VERSION_MISMATCH'),
  });
  expect(recover).toHaveBeenCalledTimes(2);
  await iam.authenticate(at);
  expect(recover).toHaveBeenCalledTimes(3);
});
it('strictly checks the complete snapshot, four version claims and subscription boundaries', async () => {
  const { iam, read, recover } = setup();
  const at = await sign(claims);
  jest.spyOn(Date, 'now').mockReturnValue(now * 1000);
  for (const [name, row] of Object.entries(full).slice(0, 4)) {
    read.mockResolvedValue(Object.values({ ...full, [name]: { ...row, version: 2 } }));
    await expect(iam.authenticate(at)).rejects.toMatchObject(
      failure(401, name.toUpperCase() + '_VERSION_MISMATCH'),
    );
  }
  for (const window of [
    { startsAt: now + 1 },
    { startsAt: now - 10, expiresAt: now },
    { status: 'DISABLED' },
  ]) {
    read.mockResolvedValue(
      Object.values({ ...full, entitlement: { ...full.entitlement, ...window } }),
    );
    await expect(iam.authenticate(at)).rejects.toMatchObject(
      failure(403, 'PRODUCT_NOT_SUBSCRIBED'),
    );
  }
  expect(recover).not.toHaveBeenCalled();
  read.mockResolvedValue(Object.values({ ...full, account: { ...active, extra: true } }));
  await iam.authenticate(at);
  expect(recover).toHaveBeenCalledTimes(1);
  recover.mockResolvedValue({ ...full, entitlement: { ...active, expiresAt: null } });
  await expect(iam.authenticate(at)).rejects.toMatchObject(failure(503, 'AUTH_STATE_UNAVAILABLE'));
});
it('verifies OIDC nonce, subject and response tenant, and separates Basic from Bearer', async () => {
  const { client } = setup();
  const at = await sign(claims);
  const identity = { iss: issuer, sub, aud: [web], exp: now + 600, nonce: 'nonce' };
  const body = {
    access_token: at,
    token_type: 'Bearer',
    refresh_token: 'opaque',
    expires_in: 600,
    tenant_id: tenant,
    membership_id,
    membership_version: 1,
    tenant_fallback: false,
  };
  const send = jest.spyOn(globalThis, 'fetch');
  for (const bad of [
    {},
    { id_token: await sign({ ...identity, sub: randomUUID() }) },
    { id_token: await sign({ ...identity, nonce: 'other' }) },
    { id_token: await sign({ ...identity, aud: ['FORM'] }) },
    { id_token: await sign(identity), membership_id: randomUUID() },
    { id_token: await sign(identity), membership_version: 2 },
    { id_token: await sign(identity), scope: 'openid profile' },
    { id_token: await sign(identity), tenant_id: randomUUID() },
  ]) {
    send.mockResolvedValueOnce(Response.json({ ...body, ...bad }));
    await expect(client.exchange('code', 'verifier', 'nonce')).rejects.toThrow();
  }
  send.mockResolvedValueOnce(Response.json({ ...body, id_token: await sign(identity) }));
  const pair = await client.exchange('code', 'verifier', 'nonce');
  expect(pair).toMatchObject({ sid, sub, client_id: web });
  expect(pair).not.toHaveProperty('id_token');
  send.mockResolvedValueOnce(Response.json(body));
  await client.refresh('opaque');
  expect(send.mock.calls.at(-1)?.[1]?.headers).toMatchObject({
    Authorization: expect.stringMatching(/^Basic /),
  });
  send.mockResolvedValueOnce(Response.json(body));
  await client.switchTenant('source', tenant);
  expect(send.mock.calls.at(-1)).toMatchObject([
    issuer + '/api/auth/switch-tenant',
    {
      headers: { Authorization: 'Bearer source' },
      body: JSON.stringify({ target_tenant_id: tenant }),
    },
  ]);
});

it('only active personal accounts in this tenant qualify for grants', async () => {
  const fixtures = Array.from({ length: 101 }, () => ({
    tenant_id: tenant,
    membership_id: randomUUID(),
    account_id: randomUUID(),
    display_name: '店长',
    member_status: 'ACTIVE',
  }));
  const excluded = [
    { member_status: 'DISABLED' },
    { member_status: 'REMOVED' },
    { account_type: 'TENANT_ADMIN' },
    { account_type: 'PLATFORM' },
  ].map((row) => ({
    ...fixtures[0],
    membership_id: randomUUID(),
    account_id: randomUUID(),
    ...row,
  }));
  const directory = new MemberDirectory(
    new ConfigService({
      BASE_PLATFORM_MODE: 'mock',
      IAM_MEMBER_FIXTURES: JSON.stringify([
        ...fixtures,
        ...excluded,
        { ...fixtures[0], membership_id: randomUUID(), account_id: sub, account_active: false },
        { ...fixtures[0], membership_id: randomUUID(), account_id: sub, tenant_id: randomUUID() },
        {
          ...fixtures[0],
          membership_id: randomUUID(),
          account_id: randomUUID(),
          phone: '13800001234',
          display_name: 'Li',
        },
      ]),
    }),
  );
  await requestContext.runForTenant(
    tenant,
    async () => {
      for (const row of excluded) {
        if ('member_status' in row && row.member_status !== 'ACTIVE') {
          await expect(directory.one(row.membership_id)).resolves.toMatchObject({
            membershipStatus: row.member_status,
            productAdmin: false,
          });
        } else
          await expect(directory.one(row.membership_id)).rejects.toMatchObject({ status: 503 });
      }
      await expect(directory.one(fixtures[100].membership_id)).resolves.toMatchObject({
        displayName: '店长',
      });
      expect((await directory.search({ keyword: '店长', limit: '100' })).items).toHaveLength(100);
      await expect(directory.search({ keyword: '123' })).rejects.toMatchObject({ status: 400 });
      for (const keyword of ['1234', '13800001234', '+86 138 0000 1234', 'li']) {
        expect((await directory.search({ keyword })).items).toEqual([
          { membership_id: expect.any(String), name: 'Li' },
        ]);
      }
    },
    { accountId: sub, membershipId: membership_id },
  );
});
it('rejects reserved or malformed product and client registrations', () => {
  for (const IAM_PRODUCT_CODE of ['IAM_ADMIN', 'store', 'A-B', '1'])
    expect(() => validateEnv({ IAM_PRODUCT_CODE })).toThrow();
  expect(() => validateEnv({ BFF_CLIENT_ID: 'store-web' })).toThrow();
});

it('checks the actual miniapp API root for the deployment', () => {
  for (const url of [undefined, issuer, issuer + '/api/api', 'https://other.test/api']) {
    expect(() => checkMiniEndpoint(issuer, url)).toThrow(/VITE_IAM_BASE_URL/);
  }
  expect(() => checkMiniEndpoint(issuer, issuer + '/api/')).not.toThrow();
});

it('keeps recovery throttling distinct from caller throttling and preserves retry metadata', async () => {
  const { iam, recover } = setup([]);
  recover.mockRejectedValueOnce(
    internalFailure({ status: 429, data: { request_id: 'trace' }, retryAfter: '5' }),
  );
  const token = await sign(claims);
  await expect(iam.authenticate(token)).rejects.toMatchObject({
    status: 503,
    code: 50003,
    details: { reason: 'AUTH_STATE_UNAVAILABLE', request_id: 'trace', retry_after: 5 },
  });
  await expect(iam.authenticate(token)).resolves.toMatchObject({ sub });
  expect(recover).toHaveBeenCalledTimes(2);
});

it('verifies discovery and exact product registration before deployment', async () => {
  const { checkIam } = await import('../src/config/check-iam');
  const env = validateEnv({
    IAM_PRODUCT_CODE: 'FORM',
    BFF_CLIENT_ID: web,
    IAM_MINI_CLIENT_ID: mini,
    IAM_ISSUER: issuer,
    IAM_JWKS_URL: issuer + '/.well-known/jwks.json',
  });
  const product_id = randomUUID();
  const data = {
    product: { product_id, product_code: 'FORM', status: 'ACTIVE' },
    redis_product: 'FORM',
    certificate_product: 'FORM',
    clients: [
      {
        product_id,
        client_type: 'WEB',
        client_id: web,
        redirect_uris: [env.BFF_ORIGIN + '/api/v1/bff/callback'],
      },
      { product_id, client_type: 'WECHAT_MINI', client_id: mini, redirect_uris: [] },
    ],
  };
  const http = jest.spyOn(globalThis, 'fetch');
  await expect(checkIam(env, { ...data, redis_product: 'OTHER' }, mini)).rejects.toThrow(/ACL/);
  await expect(checkIam({ ...env, API_PREFIX: 'other' }, data, mini)).rejects.toThrow(/callback/);
  expect(http).not.toHaveBeenCalled();
  const result = {
    issuer,
    jwks_uri: env.IAM_JWKS_URL,
    authorization_endpoint: issuer + '/oauth2/authorize',
    token_endpoint: issuer + '/oauth2/token',
  };
  http
    .mockResolvedValueOnce(Response.json(result))
    .mockResolvedValueOnce(Response.json({ ...result, issuer: 'other' }));
  await checkIam(env, data, mini);
  await expect(checkIam(env, data, mini)).rejects.toThrow(/discovery/);
});

it('limits unknown kid reloads, accepts a rotated key alongside the old key and classifies JWKS outages', async () => {
  const { iam } = setup();
  const at = await sign(claims);
  const before = keyRequests;
  await iam.authenticate(at);
  const fresh = await generateKeyPair('RS256');
  const next = await new SignJWT(claims)
    .setProtectedHeader({ kid: 'k2', alg: 'RS256' })
    .sign(fresh.privateKey);
  try {
    rotatedKey = { ...(await exportJWK(fresh.publicKey)), kid: 'k2', alg: 'RS256' };
    jest.spyOn(Date, 'now').mockReturnValue((now + 60) * 1000);
    await iam.authenticate(next);
    await iam.authenticate(at);
    await expect(iam.authenticate(await sign(claims, 'unknown'))).rejects.toMatchObject({
      status: 401,
    });
    expect(keyRequests - before).toBe(2);
    keyStatus = 503;
    await expect(setup().iam.authenticate(at)).rejects.toMatchObject(
      failure(503, 'AUTH_STATE_UNAVAILABLE'),
    );
  } finally {
    keyStatus = 200;
    rotatedKey = undefined;
  }
});
it('checks access token expiry again after recovery', async () => {
  const { iam, recover } = setup([]);
  recover.mockImplementationOnce(async () => {
    jest.spyOn(Date, 'now').mockReturnValue((now + 600) * 1000);
    return full;
  });
  await expect(iam.authenticate(await sign(claims))).rejects.toMatchObject(
    failure(401, 'TOKEN_EXPIRED'),
  );
  expect(recover).toHaveBeenCalledTimes(1);
});

it('refuses same-version rehire and never combines different membership recoveries', async () => {
  const { iam, read, recover } = setup();
  const token = await sign(claims);
  for (const name of ['membership', 'session'] as const) {
    const changed = { ...full, [name]: { ...full[name], membershipId: randomUUID() } };
    read.mockResolvedValueOnce(Object.values(changed));
    await expect(iam.authenticate(token)).rejects.toMatchObject({ status: 401 });
    expect(recover).not.toHaveBeenCalled();
    read.mockResolvedValueOnce([]);
    recover.mockResolvedValueOnce(changed);
    await expect(iam.authenticate(token)).rejects.toMatchObject({ status: 401 });
    expect(recover).toHaveBeenCalledWith({
      accountId: sub,
      tenantId: tenant,
      membershipId: membership_id,
      productCode: 'FORM',
      sid,
    });
    recover.mockClear();
    const old = { ...full, [name]: { ...full[name], membershipId: undefined } };
    read.mockResolvedValueOnce(Object.values(old));
    recover.mockResolvedValueOnce(old);
    await expect(iam.authenticate(token)).rejects.toMatchObject({ status: 503 });
    recover.mockClear();
  }
  for (const status of ['DISABLED', 'REMOVED']) {
    read.mockResolvedValueOnce(
      Object.values({ ...full, membership: { ...full.membership, status } }),
    );
    await expect(iam.authenticate(token)).rejects.toMatchObject(
      failure(401, 'MEMBERSHIP_' + status),
    );
  }
});
