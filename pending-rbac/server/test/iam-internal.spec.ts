import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, Server } from 'node:https';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { HttpBasePlatformClient } from '../src/infra/base-platform/base-platform.client';
import { MemberDirectory } from '../src/modules/members/member-directory';
import { ProfileService } from '../src/modules/auth/profile.service';
import { requestContext } from '../src/common/context/request-context';

const directory = mkdtempSync(join(tmpdir(), 'store-iam-'));
const cert = join(directory, 'local.pem'),
  key = join(directory, 'local.key');
const query = {
  tenantId: randomUUID(),
  accountId: randomUUID(),
  sid: randomUUID(),
  productCode: 'FORM',
};
let server: Server;
let config: ConfigService;
let status = 200,
  body: unknown = {};
const calls: {
  method?: string;
  path?: string;
  verified: boolean;
  bearer?: string;
  data: string;
}[] = [];
beforeAll(async () => {
  // Isolated self-signed test certificate. No deployment files are read.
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
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  );
  server = createServer(
    {
      key: readFileSync(key),
      cert: readFileSync(cert),
      ca: readFileSync(cert),
      requestCert: true,
      rejectUnauthorized: true,
    },
    (req, res) => {
      let data = '';
      req.on('data', (chunk) => (data += chunk));
      req.on('end', () => {
        calls.push({
          method: req.method,
          path: req.url,
          verified: 'authorized' in req.socket && !!req.socket.authorized,
          bearer: req.headers.authorization,
          data,
        });
        res.writeHead(status, { 'Content-Type': 'application/json', 'Retry-After': '5' });
        res.end(JSON.stringify(body));
      });
    },
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  config = new ConfigService({
    BASE_PLATFORM_MODE: 'http',
    IAM_MEMBERS_URL: 'https://127.0.0.1:' + (server.address() as AddressInfo).port,
    IAM_MEMBERS_KEY: key,
    IAM_MEMBERS_CERT: cert,
    IAM_MEMBERS_CA: cert,
    IAM_TIMEOUT_MS: 2000,
  });
});
afterAll(() => {
  server?.closeAllConnections();
  server?.close();
  rmSync(directory, { recursive: true, force: true });
});

it('uses mTLS and never maps a gateway route or service authentication error to a revoked user', async () => {
  const client = new HttpBasePlatformClient(config);
  status = 200;
  body = { example: true };
  expect(await client.recover(query)).toEqual(body);
  expect(calls[0]).toEqual({
    method: 'POST',
    path: '/internal/iam/auth-state',
    verified: true,
    bearer: undefined,
    data: JSON.stringify(query),
  });
  for (const code of [401, 403, 404, 500]) {
    status = code;
    body = { code: 'NOT_FOUND' };
    await expect(client.recover(query)).rejects.toMatchObject({ status: 503, code: 50003 });
  }
  status = 404;
  body = { code: 'AUTH_CONTEXT_NOT_FOUND' };
  await expect(client.recover(query)).rejects.toMatchObject({ status: 401 });
  body = { code: 'AUTH_CONTEXT_NOT_FOUND', request_id: 'iam-trace' };
  await expect(client.recover(query)).rejects.toMatchObject({
    status: 401,
    response: { details: { reason: 'SESSION_REVOKED', request_id: 'iam-trace' } },
  });
  status = 429;
  body = { code: 'RATE_LIMITED', request_id: 'trace' };
  await expect(client.recover(query)).rejects.toMatchObject({
    status: 429,
    details: { request_id: 'trace', retry_after: 5 },
  });
  await expect(
    new HttpBasePlatformClient(new ConfigService({})).recover(query),
  ).rejects.toMatchObject({ status: 503 });
});

it('preserves a safe request id when IAM rejects a directory search', async () => {
  const members = new MemberDirectory(config);
  status = 400;
  body = { code: 'INVALID_REQUEST', request_id: 'search-trace' };
  await requestContext.runForTenant(
    query.tenantId,
    async () => {
      await expect(members.search({ keyword: '12+34' })).rejects.toMatchObject({
        status: 400,
        response: { details: { reason: 'INVALID_REQUEST', request_id: 'search-trace' } },
      });
    },
    query.accountId,
  );
});

it('provisions only the verified tenant/account, handles null and never updates an existing receipt', async () => {
  const { accountId, tenantId } = query;
  const businessProfile = { createMany: jest.fn() },
    invitationReceipt = { createMany: jest.fn() };
  const tx = { businessProfile, invitationReceipt };
  const db = {
    $transaction: jest.fn(async (work) => {
      expect(requestContext.requireTenant()).toBe(tenantId);
      expect(requestContext.requireUser()).toBe(accountId);
      return work(tx);
    }),
  };
  const profile = new ProfileService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    config,
    db as never,
  );
  status = 200;
  body = { invitation_id: null };
  await profile.provision(accountId, tenantId);
  expect(invitationReceipt.createMany).not.toHaveBeenCalled();
  const invitationId = randomUUID();
  body = { invitation_id: invitationId };
  await Promise.all([
    profile.provision(accountId, tenantId),
    profile.provision(accountId, tenantId),
  ]);
  expect(calls.at(-1)?.path).toBe(
    '/internal/iam/tenants/' + tenantId + '/members/' + accountId + '/invitation-grant',
  );
  expect(invitationReceipt.createMany).toHaveBeenCalledWith({
    data: { accountId, tenantId, invitationId },
    skipDuplicates: true,
  });
  const count = calls.length;
  await expect(
    requestContext.runForTenant(
      randomUUID(),
      () => profile.provision(accountId, tenantId),
      accountId,
    ),
  ).rejects.toMatchObject({ status: 403 });
  expect(calls).toHaveLength(count);
  body = { invitation_id: 'malformed' };
  await expect(profile.provision(accountId, tenantId)).rejects.toMatchObject({ status: 503 });
  expect(db.$transaction).toHaveBeenCalledTimes(3);
});

it('verifies a batch over mTLS and rejects uncertain or inconsistent results without fallback', async () => {
  const members = new MemberDirectory(config);
  const ids = Array.from({ length: 200 }, () => randomUUID());
  const first = { account_id: ids[0], display_name: '甲' };
  const last = { account_id: ids[199], display_name: '乙' };
  await requestContext.runForTenant(
    query.tenantId,
    async () => {
      const before = calls.length;
      for (const invalid of [[], [...ids, randomUUID()], [ids[0], ids[0]], ['bad']]) {
        await expect(members.activeNames(invalid)).rejects.toMatchObject({ status: 400 });
      }
      status = 200;
      body = { items: [last, first] };
      await expect(members.activeNames(ids)).resolves.toEqual(
        new Map([
          [ids[0], '甲'],
          [ids[199], '乙'],
        ]),
      );
      expect(calls.slice(before)).toEqual([
        {
          method: 'POST',
          path: '/internal/iam/tenants/' + query.tenantId + '/members/active-batch',
          verified: true,
          bearer: undefined,
          data: JSON.stringify({ account_ids: ids }),
        },
      ]);
      body = { items: [first] };
      await expect(members.activeName(ids[0])).resolves.toBe('甲');
      body = { items: [] };
      await expect(members.activeName(ids[0])).rejects.toMatchObject({ status: 404 });
      for (const items of [
        [first, first],
        [last],
        [{ ...first, display_name: ' ' }],
        [{ ...first, member_status: 'ACTIVE' }],
      ]) {
        body = { items };
        await expect(members.activeName(ids[0])).rejects.toMatchObject({ status: 503 });
        await expect(members.activeNames([ids[0]])).rejects.toMatchObject({
          status: 503,
          code: 50003,
          details: { reason: 'AUTH_STATE_UNAVAILABLE' },
        });
      }
      status = 503;
      body = { items: [first] };
      const count = calls.length;
      await expect(members.activeNames(ids)).rejects.toMatchObject({ status: 503 });
      expect(calls).toHaveLength(count + 1);
    },
    query.accountId,
  );
});
