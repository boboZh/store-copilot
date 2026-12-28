import { ConfigService } from '@nestjs/config';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TLSSocket } from 'node:tls';
import { validateEnv, validateWorkerEnv } from '../src/config';
import { requestContext } from '../src/common/context/request-context';
import { internalRequest } from '../src/infra/base-platform/base-platform.client';
import { WechatIam } from '../src/modules/notifications/wechat-iam';

const dir = mkdtempSync(join(tmpdir(), 'wx03-'));
function identity(name: string) {
  const cert = join(dir, name + '.pem'),
    key = join(dir, name + '.key');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=' + name,
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  );
  return { cert, key };
}
const api = identity('store-api'),
  worker = identity('store-worker');
const calls: { path?: string; service: string; method?: string; bearer?: string; body: unknown }[] =
  [];
const tenant = randomUUID(),
  member = randomUUID(),
  second = randomUUID(),
  ref = 'a'.repeat(64);
const target = { clientId: 'cli_22222222222242228222222222222222', appId: 'wx-example' };
const available = { membership_id: member, status: 'AVAILABLE', binding_id: randomUUID() };
const missing = { membership_id: second, status: 'UNAVAILABLE' };
const token = {
  app_id: target.appId,
  expires_in: 10,
  access_token: 'sample',
  token_version: randomUUID(),
};
let response: unknown,
  status = 200;
const server = createServer(
  {
    cert: readFileSync(api.cert),
    key: readFileSync(api.key),
    ca: [readFileSync(worker.cert), readFileSync(api.cert)],
    requestCert: true,
    rejectUnauthorized: true,
  },
  (req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const service = (req.socket as TLSSocket).getPeerCertificate().subject.CN;
      calls.push({
        service: String(service),
        path: req.url,
        method: req.method,
        bearer: req.headers.authorization,
        body: JSON.parse(raw),
      });
      const denied = service !== 'store-worker' && req.url?.includes('/wechat/');
      if (status === 504) return;
      res.writeHead(denied ? 403 : status, {
        'Content-Type': 'application/json',
        'Retry-After': '7',
      });
      res.end(
        JSON.stringify(
          denied
            ? { code: 'ACCESS_DENIED', message: 'denied', request_id: randomUUID() }
            : response,
        ),
      );
    });
  },
);
let config: ConfigService, client: WechatIam;
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const raw = {
    BASE_PLATFORM_MODE: 'http',
    IAM_MEMBERS_URL: 'https://127.0.0.1:' + (server.address() as AddressInfo).port,
    IAM_MEMBERS_CA: api.cert,
    IAM_MEMBERS_CERT: api.cert,
    IAM_MEMBERS_KEY: api.key,
    IAM_MINI_CLIENT_ID: target.clientId,
  };
  config = new ConfigService(validateEnv(raw));
  expect(() => validateWorkerEnv(raw)).toThrow();
  const env = validateWorkerEnv({
    ...raw,
    WECHAT_TOKEN_TIMEOUT_MS: 250,
    IAM_WORKER_CERT: worker.cert,
    IAM_WORKER_KEY: worker.key,
  });
  client = new WechatIam(new ConfigService(env), target);
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  status = 200;
  response = {};
  calls.length = 0;
});

it('uses the API certificate for ordinary requests and blocks both C07 operations locally', async () => {
  await internalRequest(config, '/internal/iam/auth-state', {});
  expect(calls[0].service).toBe('store-api');
  for (const path of [
    '/internal/iam/wechat/access-token',
    '/internal/iam/tenants/' + tenant + '/wechat/recipients/resolve',
  ])
    await expect(internalRequest(config, path, {})).rejects.toMatchObject({ status: 503 });
  expect(calls).toHaveLength(1);
});
it('uses only the worker identity for C07, no bearer and no openid in consent mode', () =>
  requestContext.runForTenant(tenant, async () => {
    response = token;
    expect(await client.accessToken()).toEqual(token);
    expect(calls[0]).toEqual({
      path: '/internal/iam/wechat/access-token',
      service: 'store-worker',
      method: 'POST',
      bearer: undefined,
      body: { client_id: target.clientId },
    });
    response = { app_id: target.appId, items: [available] };
    expect(await client.verifyConsent(member, ref)).toEqual(available);
    expect(calls[1]).toEqual({
      path: '/internal/iam/tenants/' + tenant + '/wechat/recipients/resolve',
      service: 'store-worker',
      method: 'POST',
      bearer: undefined,
      body: { client_id: target.clientId, membership_ids: [member], consent_session_ref: ref },
    });
    await expect(client.resolveRecipients([member])).rejects.toThrow('UNAVAILABLE');
    response = { app_id: target.appId, items: [{ ...available, openid: 'example' }] };
    await expect(client.verifyConsent(member, ref)).rejects.toThrow('UNAVAILABLE');
    response = { app_id: target.appId, items: [missing, { ...available, openid: 'example' }] };
    const result = await client.resolveRecipients([member, second]);
    expect(result.get(second)).toEqual(missing);
    expect(result.get(member)).toEqual({ ...available, openid: 'example' });
    expect(calls.at(-1)?.body).toEqual({
      client_id: target.clientId,
      membership_ids: [member, second],
    });
  }));
it('rejects inconsistent snapshots, membership sets and invalid service replies', () =>
  requestContext.runForTenant(tenant, async () => {
    expect(() => client.resolveRecipients([member, member])).toThrow();
    expect(() => client.verifyConsent(member, 'sid')).toThrow();
    expect(calls).toHaveLength(0);
    for (const items of [
      [missing],
      [available, available],
      [{ ...available, extra: true }],
      [],
      [{ ...available, status: 'UNKNOWN' }],
    ]) {
      response = { app_id: target.appId, items };
      await expect(client.verifyConsent(member, ref)).rejects.toThrow('UNAVAILABLE');
    }
    response = { app_id: target.appId, items: [missing, missing] };
    await expect(client.resolveRecipients([member, second])).rejects.toThrow('UNAVAILABLE');
    response = { ...token, expires_in: 0 };
    await expect(client.accessToken()).rejects.toThrow('UNAVAILABLE');
    response = { app_id: 'other', items: [available] };
    await expect(client.verifyConsent(member, ref)).rejects.toThrow('CONFIGURATION');
    for (const [http, code, reason] of [
      [403, 'PRODUCT_NOT_SUBSCRIBED', 'PRODUCT_NOT_SUBSCRIBED'],
      [401, 'INVALID_CREDENTIALS', 'CONFIGURATION'],
      [503, 'AUTH_STATE_UNAVAILABLE', 'UNAVAILABLE'],
      [429, 'RATE_LIMITED', 'RATE_LIMITED'],
    ] as const) {
      status = http;
      response = { code, request_id: randomUUID(), message: 'sensitive' };
      await expect(client.verifyConsent(member, ref)).rejects.toMatchObject({
        reason,
        retryAfter: http === 429 ? 7 : undefined,
      });
    }
  }));

it('cancels a stalled token request without blocking recipient resolution', () =>
  requestContext.runForTenant(tenant, async () => {
    status = 504;
    const start = Date.now();
    await expect(client.accessToken()).rejects.toThrow('UNAVAILABLE');
    expect(Date.now() - start).toBeLessThan(2000);
    status = 200;
    response = { app_id: target.appId, items: [available] };
    expect(await client.verifyConsent(member, ref)).toEqual(available);
    expect(calls).toHaveLength(2);
  }));
