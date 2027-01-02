import { directorySource } from '../src/infra/prisma/directory-sync';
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
import { verifyMembers } from '../src/modules/permissions/eligibility';
import { requestContext } from '../src/common/context/request-context';

const directory = mkdtempSync(join(tmpdir(), 'store-iam-'));
const cert = join(directory, 'local.pem'),
  key = join(directory, 'local.key');
const query = {
  tenantId: randomUUID(),
  accountId: randomUUID(),
  membershipId: randomUUID(),
  sid: randomUUID(),
  productCode: 'FORM',
};
let server: Server;
let config: ConfigService;
const stalledTenant = randomUUID();
const stalledDirectory = '/internal/iam/v2/tenants/' + stalledTenant + '/directory';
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
        if (req.url === stalledDirectory) return;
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
    query,
  );
});

it('verifies a batch over mTLS and rejects uncertain or inconsistent results without fallback', async () => {
  const members = new MemberDirectory(config);
  const ids = Array.from({ length: 200 }, () => randomUUID());
  const items = ids.map((membership_id) => ({
    membership_id,
    account_id: randomUUID(),
    membership_status: 'ACTIVE',
    account_status: 'ACTIVE',
    product_admin: false,
    admin_version: 1,
    membership_version: 2,
    display_name: '甲',
  }));
  const first = items[0];
  await requestContext.runForTenant(
    query.tenantId,
    async () => {
      const before = calls.length;
      const check = (batch: string[]) => members.verify(query.tenantId, batch);
      for (const invalid of [[], [...ids, randomUUID()], [ids[0], ids[0]], ['bad']]) {
        await expect(check(invalid)).rejects.toMatchObject({ status: 400 });
      }
      await expect(members.verify(randomUUID(), ids)).rejects.toMatchObject({ status: 403 });
      status = 200;
      body = { items: items.slice().reverse() };
      const result = await verifyMembers(
        items.map((row) => ({ membershipId: row.membership_id, accountId: row.account_id })),
        members.verify.bind(members),
      );
      expect(result.members.size).toBe(200);
      expect(result.members.get(ids[0])).toMatchObject({
        accountId: first.account_id,
        productAdmin: false,
      });
      expect(calls.slice(before)).toEqual([
        {
          method: 'POST',
          path: '/internal/iam/tenants/' + query.tenantId + '/memberships/verify',
          verified: true,
          bearer: undefined,
          data: JSON.stringify({ membership_ids: ids.slice().sort() }),
        },
      ]);
      const unknown = { membership_id: ids[0], membership_status: 'UNKNOWN' };
      for (const rows of [
        [],
        [first, first],
        [items[199]],
        [{ ...first, display_name: ' ' }],
        [unknown],
        [{ ...unknown, account_id: query.accountId }],
        [{ ...first, product_admin: 1 }],
        [{ ...first, product_admin: true }],
        [{ ...first, product_admin: true, admin_version: 2, account_status: 'DISABLED' }],
      ]) {
        body = { items: rows };
        await expect(check([ids[0]])).rejects.toMatchObject({
          status: 503,
          code: 50003,
          details: { reason: 'MEMBERSHIP_UNCONFIRMED' },
        });
      }
      body = { items: [first, first] };
      await expect(check(ids.slice(0, 2))).rejects.toMatchObject({ status: 503 });
      body = { items: [first] };
      await expect(check(ids)).rejects.toMatchObject({ status: 503 });
      await expect(members.one(first.membership_id, randomUUID())).rejects.toMatchObject({
        status: 503,
      });
      status = 503;
      const count = calls.length;
      await expect(check(ids)).rejects.toMatchObject({ status: 503 });
      expect(calls).toHaveLength(count + 1);
      status = 429;
      body = { code: 'RATE_LIMITED' };
      await expect(check(ids)).rejects.toMatchObject({ status: 503, details: { retry_after: 5 } });
      await expect(members.search({})).rejects.toMatchObject({ status: 429 });
      status = 403;
      body = { code: 'PRODUCT_NOT_SUBSCRIBED' };
      await expect(check(ids)).rejects.toMatchObject({ status: 403 });
      status = 200;
      await expect(
        new MemberDirectory(
          new ConfigService({
            ...config.get('missing', {}),
            IAM_MEMBERS_URL: config.get('IAM_MEMBERS_URL'),
            IAM_MEMBERS_CERT: cert,
            IAM_MEMBERS_KEY: key,
            IAM_TIMEOUT_MS: 1000,
          }),
        ).one(ids[0]),
      ).rejects.toMatchObject({ status: 503 });
    },
    query,
  );
});

it('uses the current membership and exact account for invitation grants', async () => {
  const members = new MemberDirectory(config);
  await requestContext.runForTenant(
    query.tenantId,
    async () => {
      status = 200;
      const valid = {
        membership_id: query.membershipId,
        account_id: query.accountId,
        invitation_id: randomUUID(),
      };
      for (const invitation_id of [null, valid.invitation_id]) {
        body = { ...valid, invitation_id };
        await expect(members.invitation()).resolves.toBe(invitation_id);
        expect(calls.at(-1)).toMatchObject({
          method: 'GET',
          path:
            '/internal/iam/tenants/' +
            query.tenantId +
            '/memberships/' +
            query.membershipId +
            '/invitation-grant',
          verified: true,
          bearer: undefined,
          data: '',
        });
      }
      for (const change of [
        { account_id: randomUUID() },
        { membership_id: randomUUID() },
        { invitation_id: 'bad' },
        { invitation_id: undefined },
      ]) {
        body = { ...valid, ...change };
        await expect(members.invitation()).rejects.toMatchObject({ status: 503 });
      }
      status = 404;
      body = { code: 'MEMBERSHIP_NOT_FOUND' };
      await expect(members.invitation()).rejects.toMatchObject({ status: 503 });
      expect(calls.at(-1)?.path).toMatch(/memberships\/verify$/);
    },
    query,
  );
});

it('uses only the dedicated mTLS identity for V2 directory sync', async () => {
  const dedicated = new ConfigService({
    IAM_DIRECTORY_URL: config.get('IAM_MEMBERS_URL'),
    IAM_DIRECTORY_CERT: cert,
    IAM_DIRECTORY_KEY: key,
    IAM_DIRECTORY_CA: cert,
    IAM_TIMEOUT_MS: 2000,
  });
  status = 200;
  body = { items: [], org_directory_version: 5, org_authz_version: 2 };
  const request = { since_directory_version: 5, limit: 500 };
  await expect(directorySource(config)(query.tenantId, request)).rejects.toMatchObject({
    status: 503,
  });
  await expect(directorySource(dedicated)(query.tenantId, request)).resolves.toEqual(body);
  expect(calls.at(-1)).toEqual({
    method: 'POST',
    path: '/internal/iam/v2/tenants/' + query.tenantId + '/directory',
    verified: true,
    bearer: undefined,
    data: JSON.stringify(request),
  });
});

it('fails closed when the authenticated directory connection stops responding', async () => {
  const source = directorySource(
    new ConfigService({
      IAM_DIRECTORY_URL: config.get('IAM_MEMBERS_URL'),
      IAM_DIRECTORY_CERT: cert,
      IAM_DIRECTORY_KEY: key,
      IAM_DIRECTORY_CA: cert,
      IAM_TIMEOUT_MS: 500,
    }),
  );
  const before = calls.length;
  await expect(source(stalledTenant, { limit: 500 })).rejects.toMatchObject({
    status: 503,
  });
  expect(calls.slice(before)).toEqual([
    expect.objectContaining({ path: stalledDirectory, verified: true }),
  ]);
});
