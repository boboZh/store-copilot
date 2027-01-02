import { Readable } from 'node:stream';
import { SopFiles } from '../../src/modules/sop/export';
import { OssService } from '../../src/modules/files/oss.service';
import type { FastifyRequest } from 'fastify';
import { VoiceAccess } from '../../src/modules/voice/voice-gateway';
import { AiQueue } from '../../src/modules/ai/ai-queue';
import { ConfigService } from '@nestjs/config';
import { V2SessionStore } from '../../src/modules/auth/v2-session-store';
import { PrismaService } from '../../src/infra/prisma/prisma.service';
import { requestContext } from '../../src/common/context/request-context';
import { configureWorkerV2 } from '../../src/modules/permissions/jobs-v2';
import { AiAccess } from '../../src/modules/ai/ai-access';
import { VerifiedPeople } from '../../src/modules/permissions/verified-people';
import { eligible, prepareDelivery } from '../../src/modules/notifications/access';
import { randomUUID } from 'node:crypto';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { PrismaClient } from '@prisma/client';
import { adapterV2, IsolatedRoutes } from '../../src/main-v2';
import { RedisService } from '../../src/infra/redis/redis.service';
import { RuntimeV2, RuntimeFailure } from '../../src/infra/base-platform/runtime-v2';
import { IamService, V2Identity } from '../../src/modules/auth/iam.service';
import { BffSession } from '../../src/modules/auth/bff-session';
import { MemberDirectory } from '../../src/modules/members/member-directory';
import { sessionRef } from '../../src/modules/auth/role-session';
import { syncDirectory } from '../../src/infra/prisma/directory-sync';
import { V2AuthorizationService } from '../../src/modules/permissions/authorization-v2';

const url = process.env.DATABASE_URL,
  source = process.env.DIRECTORY_TEST_URL;
if (
  !url?.match(/^postgresql:\/\/rbac_runtime:[a-f0-9]+@127\.0\.0\.1:\d+\/store_v2_test$/) ||
  source !== url.replace('rbac_runtime', 'store_directory_sync')
)
  throw new Error('仅允许 run-db.sh 的隔离库');
const db = new PrismaClient({ datasourceUrl: url }),
  sync = new PrismaClient({ datasourceUrl: source });
const now = Math.floor(Date.now() / 1000);
const actor = (): V2Identity => ({
  tenant_id: randomUUID(),
  sub: randomUUID(),
  membership_id: randomUUID(),
  client_id: 'cli_00000000000040008000000000000001',
  client_type: 'WECHAT_MINI',
  sid: randomUUID(),
  authz_version: 4,
  org_authz_version: 1,
  membership_version: 2,
  account_token_version: 1,
  tenant_version: 1,
  entitlement_version: 1,
  iat: now,
  deadline: now + 600,
  exp: now + 600,
  absoluteExpiresAt: now + 1200,
  aud: ['FORM'],
  jti: 'test',
});
const role = { role_id: randomUUID(), grant_id: randomUUID() };
const second = { role_id: randomUUID(), grant_id: randomUUID() };
const shop = randomUUID();
const choice = { ...role, name: '甲', scope_type: 'OWN_STORES', can_use_tenant_view: false };
let id = actor(),
  items = [choice],
  invite: string | null = null;
let app: NestFastifyApplication;
const candidates = jest.fn(),
  eligibility = jest.fn(),
  verify = jest.fn();
const call = jest.fn();
const cursors = new Map<string, string>();
const web = 'a'.repeat(43);
const cookie = '__Host-store-v2=' + web;
const sessions = { identity: jest.fn(async () => id), profile: jest.fn(async () => ({})) };
beforeAll(async () => {
  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        ignoreEnvFile: true,
        load: [() => ({ DATABASE_URL: url, BFF_ORIGIN: 'https://store.test' })],
      }),
      IsolatedRoutes,
    ],
  })
    .overrideProvider(RedisService)
    .useValue({
      setJson: async (k: string, v: unknown) => cursors.set(k, JSON.stringify(v)),
      getJson: async (k: string) => JSON.parse(cursors.get(k) ?? 'null'),
      del: async (k: string) => Number(cursors.delete(k)),
      invalidateScopes: () => {},
      get: (k: string) => cursors.get(k),
      set: (k: string, v: string) => cursors.set(k, v),
    })
    .overrideProvider(RuntimeV2)
    .useValue({ call })
    .overrideProvider(IamService)
    .useValue({ authenticate: async () => id })
    .overrideProvider(MemberDirectory)
    .useValue({
      candidates,
      eligibility,
      verify,
      one: async () => ({
        accountId: id.sub,
        membershipId: id.membership_id,
        displayName: '甲',
        accountStatus: 'ACTIVE',
        membershipStatus: 'ACTIVE',
        membershipVersion: 2n,
      }),
      invitation: async () => invite,
    })
    .overrideProvider(BffSession)
    .useValue(sessions)
    .compile();
  app = module.createNestApplication<NestFastifyApplication>(adapterV2(), { bodyParser: false });
  await app.init();
});
afterAll(async () => {
  await app?.close();
  await db.$disconnect();
  await sync.$disconnect();
});
beforeEach(() => {
  for (const mock of [verify, candidates, eligibility]) mock.mockReset();
  id = actor();
  items = [choice];
  invite = null;
  call.mockReset().mockImplementation(async (t, key, body) => {
    expect(t).toBe(id.tenant_id);
    const versions = { authz_version: id.authz_version, org_authz_version: id.org_authz_version };
    if (key === 'roleChoices') return { items, ...versions };
    if (key === 'validateContext') {
      if (body.role_id === second.role_id && body.view) throw new RuntimeFailure('ACCESS_DENIED');
      return {
        ...versions,
        valid: true,
        binding: body.role_id === second.role_id ? second : role,
        ...(body.view ? { view_name: '一店' } : {}),
      };
    }
    if (key === 'checkAccess')
      return {
        ...versions,
        max_age_seconds: 0,
        allowed: false,
        restriction: 'DENY',
        operation_results: [
          { operation: 'inspection.create', allowed: false, restriction: 'DENY' },
          { operation: 'action.read', allowed: true, restriction: 'NONE' },
        ],
      };
    if (key === 'searchNodes') return { org_authz_version: 1, items: [], next_cursor: 'upstream' };
    if (key === 'resolveScope')
      return {
        ...versions,
        allowed: true,
        restriction: 'NONE',
        mode: 'STORE_IDS',
        store_ids: [shop],
        max_age_seconds: 0,
      };
    throw new Error('unexpected route ' + key);
  });
});
function headers(version = '1') {
  return {
    authorization: 'Bearer test',
    'x-session-ref': sessionRef(id.sid),
    'x-context-version': version,
  };
}
const me = '/api/v2/me';
function load() {
  return app.inject({ method: 'GET', url: me, headers: { authorization: 'Bearer test' } });
}
function select(version = '1', target = shop, key = randomUUID(), binding = role) {
  return app.inject({
    method: 'PUT',
    url: me + '/context',
    headers: { ...headers(version), 'idempotency-key': key },
    payload: { ...binding, view: { kind: 'STORE', id: target } },
  });
}
it('runs without local authorization, delegation, region or grant tables and seeds', async () => {
  const [row] = await db.$queryRaw<{ absent: boolean }[]>`SELECT
    to_regprocedure('public.seed_builtin_v3(text)') IS NULL AND
    NOT EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace AND relname IN
    ('regions','role_definitions','permission_definitions','role_permissions','grant_scopes','member_grants','delegated_roles','delegated_permissions')) AS absent`;
  expect(row.absent).toBe(true);
});
it('returns minimal role and view states and keeps legacy entry points closed', async () => {
  const response = await load();
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    access: 'SELECT_VIEW',
    selection: role,
    context_version: '1',
  });
  expect(response.headers['x-session-ref']).toBe(sessionRef(id.sid));
  expect(response.json()).not.toHaveProperty('stores');
  expect(response.json()).not.toHaveProperty('permissions');
  expect((await app.inject({ url: '/api/v1/me' })).statusCode).toBe(404);
  items = [];
  id = actor();
  expect((await load()).json().access).toBe('NONE');
  id = actor();
  invite = randomUUID();
  expect((await load()).json().access).toBe('BASIC');
  id = actor();
  items = [choice, { ...choice, ...second }];
  expect((await load()).json().access).toBe('SELECT_ROLE');
  const page = await app.inject({ url: me + '/roles', headers: headers() });
  expect(page.json().items).toEqual(items);
});
it('binds invitations to the original member and rejects late organization state', async () => {
  items = [];
  invite = randomUUID();
  expect((await load()).json().access).toBe('BASIC');
  const first = id;
  id = { ...actor(), tenant_id: first.tenant_id };
  expect((await load()).statusCode).toBe(503);
  id = { ...first, org_authz_version: 2 };
  invite = null;
  expect((await load()).json().access).toBe('BASIC');
  id = first;
  expect((await load()).json().code).toBe('VERSION_CONFLICT');
});
it('rejects missing purpose locally and invalidates the upstream cursor after A to B to A', async () => {
  await load();
  const path = me + '/nodes?role_id=' + role.role_id;
  for (const suffix of ['', '&purpose=', '&purpose=X', '&purpose=OPEN&purpose=NEW']) {
    const result = await app.inject({ url: path + suffix, headers: headers() });
    expect(result.json().code).toBe('INVALID_REQUEST');
  }
  expect(call.mock.calls.some((c) => c[1] === 'searchNodes')).toBe(false);
  const a = await select();
  expect(a.json()).toMatchObject({ access: 'READY', context_version: '2' });
  const url = path + '&purpose=OPEN&limit=2';
  const first = await app.inject({ url, headers: headers('2') });
  expect(call.mock.calls.at(-1)?.[2]).toMatchObject({ purpose: 'OPEN', limit: 2 });
  expect(first.json().next_cursor).not.toBe('upstream');
  const next = url + '&cursor=' + first.json().next_cursor;
  expect((await app.inject({ url: next, headers: headers('2') })).statusCode).toBe(200);
  expect(call.mock.calls.at(-1)?.[2].cursor).toBe('upstream');
  expect((await select('2', randomUUID())).statusCode).toBe(200);
  expect((await select('3')).json().context_version).toBe('4');
  expect((await select('2')).json().code).toBe('ROLE_CONTEXT_CHANGED');
  expect((await app.inject({ url: next, headers: headers('4') })).json().code).toBe('CURSOR_STALE');
});
it('returns the same receipt on replay, detects different input and clears invalid inherited views', async () => {
  await load();
  const key = randomUUID();
  const first = await select('1', shop, key);
  expect(first.statusCode).toBe(200);
  expect((await select('2', shop)).json().context_version).toBe('2');
  expect((await select('2', shop, randomUUID(), second)).statusCode).toBe(403);
  const switched = await app.inject({
    method: 'PUT',
    url: me + '/context',
    headers: { ...headers('2'), 'idempotency-key': randomUUID() },
    payload: second,
  });
  expect(switched.json()).toMatchObject({
    access: 'SELECT_VIEW',
    selection: second,
    context_version: '3',
  });
  expect((await select('1', shop, key)).json()).toEqual(first.json());
  expect((await select('1', randomUUID(), key)).json().code).toBe('REQUEST_CONFLICT');
  expect((await load()).json().context_version).toBe('3');
});
it('serializes competing context writes, never commits a second transition', async () => {
  await load();
  const results = await Promise.all([select(), select('1', randomUUID())]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  expect(
    await db.$queryRaw`SELECT count(*) AS n FROM system_audit_logs WHERE tenant_id=${id.tenant_id}`,
  ).toEqual([{ n: 1n }]);
});
it('checks the page once and rejects incomplete decisions', async () => {
  await load();
  await select();
  const post = () =>
    app.inject({
      method: 'POST',
      url: me + '/actions',
      headers: headers('2'),
      payload: { operations: ['action.read', 'inspection.create'] },
    });
  expect((await post()).json().available_actions).toEqual(['action.read']);
  expect(call.mock.calls.filter((c) => c[1] === 'checkAccess')).toHaveLength(1);
  expect(call.mock.calls.at(-1)?.[2]).toMatchObject({ purpose: 'OPEN', store_ids: [shop] });
  call.mockResolvedValueOnce({
    authz_version: 4,
    org_authz_version: 1,
    allowed: false,
    operation_results: [],
  });
  expect((await post()).statusCode).toBe(503);
});
it('rejects an upstream allow for a retired local operation', async () => {
  await load();
  await select();
  call.mockResolvedValueOnce({
    authz_version: 4,
    org_authz_version: 1,
    allowed: true,
    operation_results: [{ operation: 'store.update', allowed: true, restriction: 'NONE' }],
  });
  const response = await app.inject({
    method: 'POST',
    url: me + '/actions',
    headers: headers('2'),
    payload: { operations: ['store.update'] },
  });
  expect(response.statusCode).toBe(503);
});
it('uses only the V2 cookie and protects writes with origin and CSRF', async () => {
  await load();
  const h = {
    cookie,
    'x-expected-tenant-id': id.tenant_id,
    'x-expected-user-id': id.sub,
    'x-session-ref': sessionRef(id.sid),
    'x-context-version': '1',
    origin: 'https://store.test',
  };
  const bff = await app.inject({ url: '/api/v2/bff/session', headers: { cookie } });
  expect(bff.headers['x-csrf-token']).toBeTruthy();
  const request = { method: 'PUT' as const, url: me + '/context', payload: role };
  expect((await app.inject({ ...request, headers: h })).statusCode).toBe(403);
  const ok = {
    ...h,
    'x-csrf-token': String(bff.headers['x-csrf-token']),
    'idempotency-key': randomUUID(),
  };
  expect((await app.inject({ ...request, headers: ok })).statusCode).toBe(200);
  expect(
    (await app.inject({ ...request, headers: { ...ok, cookie: '__Host-store-session=' + web } }))
      .statusCode,
  ).toBe(401);
});
it('filters by the selected grant and rejects a missing or different replica', async () => {
  await load();
  await select();
  const context = { ...role, context_version: '2', view: { kind: 'STORE' as const, id: shop } };
  const scope = () => app.get(V2AuthorizationService).scope(id, context, 'action.read', 'NEW');
  await expect(scope()).rejects.toMatchObject({ reason: 'AUTH_STATE_UNAVAILABLE' });
  const root = {
    kind: 'HQ',
    name: '总部',
    id: randomUUID(),
    status: 'ACTIVE',
    effective_status: 'ACTIVE',
    revision: 1,
  };
  const store = {
    ...root,
    kind: 'STORE',
    store_code: 'A',
    id: shop,
    parent_id: root.id,
    lifecycle_stage: 'REGULAR',
    planned_opening_date: null,
    actual_opening_date: null,
  };
  await syncDirectory(sync, id.tenant_id, async () => ({
    org_directory_version: 1,
    org_authz_version: 1,
    items: [root, store, { ...store, id: randomUUID(), store_code: 'B' }],
  }));
  const { stores } = await scope();
  expect(await db.$queryRaw(stores)).toEqual([{ store_id: shop }]);
  await syncDirectory(sync, id.tenant_id, async () => ({
    org_directory_version: 2,
    org_authz_version: 2,
    items: [{ ...store, status: 'DISABLED', effective_status: 'DISABLED' }],
  }));
  await expect(scope()).rejects.toMatchObject({ reason: 'AUTH_STATE_UNAVAILABLE' });
});

it.each([10, 10000])(
  'keeps profile size fixed and filters %i stores via a single subtree scope',
  async (size) => {
    const root = {
      id: randomUUID(),
      kind: 'HQ',
      name: '总部',
      status: 'ACTIVE',
      effective_status: 'ACTIVE',
      revision: 1,
    };
    const branch = { ...root, id: randomUUID(), kind: 'REGION', parent_id: root.id };
    const shopBase = {
      ...root,
      kind: 'STORE',
      lifecycle_stage: 'REGULAR',
      planned_opening_date: null,
      actual_opening_date: null,
    };
    const rows = [
      root,
      branch,
      ...Array.from({ length: size }, (_, i) => ({
        ...shopBase,
        id: randomUUID(),
        parent_id: i === 0 ? root.id : branch.id,
        store_code: String(i),
      })),
    ];
    await syncDirectory(sync, id.tenant_id, async (_, query) => {
      const start = Number(query.cursor ?? 0),
        end = start + 500;
      return {
        items: rows.slice(start, end),
        org_authz_version: 1,
        org_directory_version: 1,
        ...(end < rows.length ? { next_cursor: String(end) } : {}),
      };
    });
    await load();
    const view = { kind: 'ORG' as const, id: branch.id };
    const result = await app.inject({
      method: 'PUT',
      url: me + '/context',
      headers: { ...headers(), 'idempotency-key': randomUUID() },
      payload: { ...role, view },
    });
    expect(result.statusCode).toBe(200);
    const response = await load();
    expect(response.json()).toMatchObject({ access: 'READY', selection: role, view });
    expect(response.body.length).toBeLessThan(700);
    call.mockClear().mockResolvedValueOnce({
      org_authz_version: 1,
      authz_version: 4,
      allowed: true,
      mode: 'SUBTREE_ROOTS',
      restriction: 'NONE',
      root_node_ids: [branch.id],
      max_age_seconds: 0,
    });
    const { stores } = await app
      .get(V2AuthorizationService)
      .scope(id, { ...role, view, context_version: '2' }, 'action.read', 'OPEN');
    expect(await db.$queryRaw`SELECT count(*) AS total FROM (${stores}) scoped`).toEqual([
      { total: BigInt(size - 1) },
    ]);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][1]).toBe('resolveScope');
    call.mockClear();
    allowChecks();
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (t, k, b) =>
      k === 'resolveScope'
        ? {
            org_authz_version: 1,
            authz_version: 4,
            allowed: true,
            mode: 'SUBTREE_ROOTS',
            restriction: 'NONE',
            root_node_ids: [branch.id],
            max_age_seconds: 0,
          }
        : original(t, k, b),
    );
    const list = await app.inject({ url: '/api/v1/memos?limit=10', headers: headers('2') });
    expect(list.json()).toMatchObject({ code: 0, data: { items: [], next_cursor: null } });
    expect(call.mock.calls.filter(([, k]) => k === 'resolveScope')).toHaveLength(1);
    expect(call.mock.calls.some(([, k]) => k === 'filterStores')).toBe(false);
  },
  30000,
);

it('filters the mini badge batch before counting distinct cards, enforcing both scopes and SELF', async () => {
  await load();
  await select();
  const tenantId = id.tenant_id;
  const root = {
    kind: 'HQ',
    name: '总部',
    id: randomUUID(),
    status: 'ACTIVE',
    effective_status: 'ACTIVE',
    revision: 1,
  };
  const store = {
    ...root,
    kind: 'STORE',
    store_code: 'A',
    id: shop,
    parent_id: root.id,
    lifecycle_stage: 'REGULAR',
    planned_opening_date: null,
    actual_opening_date: null,
  };
  const b = randomUUID();
  await syncDirectory(sync, tenantId, async () => ({
    org_directory_version: 1,
    org_authz_version: 1,
    items: [root, store, { ...store, id: b, store_code: 'B' }],
  }));
  await db.tenantRule.upsert({
    where: { tenantId },
    create: { tenantId, lossCount: 2 },
    update: { lossCount: 2 },
  });
  const { id: categoryId } = await db.tagCategory.findFirstOrThrow({
    where: { tenantId, code: 'LOSS', workstream: 'A' },
  });
  const tags = await db.tagItem.findMany({ where: { tenantId, categoryId, countsAsLoss: true } });
  expect(tags).toHaveLength(2);
  const add = async (storeId: string) => {
    const memo = await db.voiceMemo.create({
      data: {
        tenantId,
        storeId,
        storeLifecycleSnapshot: 'REGULAR',
        creatorMembershipId: id.membership_id,
        creatorAccountId: id.sub,
        creatorNameSnapshot: '甲',
        contentText: '破损',
        clientMsgId: randomUUID(),
        aiRoleId: role.role_id,
        aiGrantId: role.grant_id,
        aiOperation: 'memo.create',
        aiActorMembershipId: id.membership_id,
        aiActorAccountId: id.sub,
        aiActorNameSnapshot: '甲',
      },
    });
    const card = await db.memoCard.create({
      data: {
        tenantId,
        categoryId,
        memoId: memo.id,
        riskLevel: 'NEUTRAL',
        summary: '破损',
        routingTarget: 'ARCHIVE',
      },
    });
    await db.bizTagRelation.createMany({
      data: tags.map((tag) => ({
        tenantId,
        bizType: 'MEMO_CARD',
        bizId: card.id,
        tagItemId: tag.id,
      })),
    });
  };
  const url = '/api/v2/stores/loss-alerts/batch';
  const query = (store_ids = [b, randomUUID(), shop], version = '2') =>
    app.inject({
      url,
      method: 'POST',
      headers: headers(version),
      payload: { store_ids, purpose: 'OPEN' },
    });
  await add(shop);
  expect((await query()).json()).toEqual({ alert_store_ids: [] });
  await add(shop);
  await add(b);
  await add(b);
  const both = {
    authz_version: 4,
    org_authz_version: 1,
    allowed: true,
    restriction: 'NONE',
    mode: 'STORE_IDS',
    store_ids: [shop, b],
    max_age_seconds: 0,
  };
  call.mockResolvedValueOnce(both);
  expect((await query()).json()).toEqual({ alert_store_ids: [shop] });
  call.mockResolvedValueOnce(both).mockResolvedValueOnce(both);
  expect((await query()).json()).toEqual({ alert_store_ids: [b, shop] });
  id = { ...id, membership_id: randomUUID(), sub: randomUUID(), sid: randomUUID() };
  await load();
  await select();
  call.mockResolvedValueOnce(both).mockResolvedValueOnce({ ...both, restriction: 'SELF' });
  expect((await query()).json()).toEqual({ alert_store_ids: [] });
  expect((await query([shop, shop])).statusCode).toBe(400);
  expect((await query([shop], '1')).statusCode).toBe(409);
  call.mockResolvedValueOnce({ ...both, allowed: false });
  expect((await query()).statusCode).toBe(403);
});

it('lists actual OPEN duties by original membership without grants, including disabled stores and historical name matches', async () => {
  id = { ...id, client_type: 'WEB' };
  await load();
  await select();
  const tenantId = id.tenant_id;
  const root = {
    kind: 'HQ',
    name: '总部',
    id: randomUUID(),
    status: 'ACTIVE',
    effective_status: 'ACTIVE',
    revision: 1,
  };
  const store = {
    ...root,
    kind: 'STORE',
    store_code: 'A',
    id: shop,
    parent_id: root.id,
    status: 'DISABLED',
    effective_status: 'DISABLED',
    lifecycle_stage: 'REGULAR',
    planned_opening_date: null,
    actual_opening_date: null,
  };
  await syncDirectory(sync, tenantId, async () => ({
    org_directory_version: 1,
    org_authz_version: 1,
    items: [root, store],
  }));
  allowChecks();
  const get = (query = '') =>
    app.inject({ url: '/api/v2/work/members' + query, headers: headers('2') });
  expect((await get()).json()).toEqual({ items: [] });
  const old = randomUUID(),
    account = randomUUID();
  await db.businessProfile.create({
    data: {
      tenantId,
      membershipId: old,
      accountId: account,
      nameSnapshot: '现名',
      accessStatus: 'DISABLED',
      removedAt: new Date(),
    },
  });
  const { id: categoryId } = await db.tagCategory.findFirstOrThrow({
    where: { tenantId, workstream: 'B', code: 'PEOPLE' },
  });
  for (const name of ['旧名', '新名'])
    await db.actionItem.create({
      data: {
        tenantId,
        storeId: shop,
        categoryId,
        actionType: 'ACTION_PLAN',
        sourceType: 'MANUAL',
        riskLevel: 'NEUTRAL',
        title: '测试',
        description: '内容',
        creatorMembershipId: id.membership_id,
        creatorAccountId: id.sub,
        creatorNameSnapshot: '甲',
        assigneeMembershipId: old,
        assigneeAccountId: account,
        assigneeNameSnapshot: name,
        reviewerMembershipId: old,
        reviewerAccountId: account,
        reviewerNameSnapshot: name,
      },
    });
  const res = await get('?keyword=' + encodeURIComponent('旧名'));
  expect(res.json()).toEqual({
    items: [
      {
        membershipId: old,
        storeId: shop,
        storeName: '总部',
        name: expect.any(String),
        assigneeCount: 2,
        reviewerCount: 2,
        pendingInspectionCount: 0,
      },
    ],
  });
  expect(
    call.mock.calls
      .filter(([, k]) => k === 'resolveScope')
      .every(([, , b]) => b.operation === 'handover.preview' && b.purpose === 'OPEN'),
  ).toBe(true);
  expect((await get('?pendingOnly=true')).statusCode).toBe(400);
  expect((await get('?keyword=no')).json()).toEqual({ items: [] });
  call
    .mockResolvedValueOnce({ authz_version: 4, org_authz_version: 1, valid: true, binding: role })
    .mockResolvedValueOnce({
      authz_version: 4,
      org_authz_version: 1,
      allowed: true,
      restriction: 'SELF',
      mode: 'STORE_IDS',
      store_ids: [shop],
    });
  expect((await get()).json()).toEqual({ items: [] });

  const next = randomUUID(),
    accountId = randomUUID();
  const member = {
    accountId,
    membershipId: next,
    accountStatus: 'ACTIVE',
    membershipStatus: 'ACTIVE',
    displayName: '接任人',
    membershipVersion: 1n,
    adminVersion: 1n,
    productAdmin: false,
  };
  candidates.mockResolvedValue({
    items: [{ membership_id: next, display_name: member.displayName }],
  });
  verify.mockResolvedValue([member]);
  const path = '/api/v1/work/handover';
  const scope = { storeId: shop, sourceMembershipId: old, kind: 'ASSIGNEE' };
  const preview = await app.inject({ url: path, query: scope, headers: headers('2') });
  expect(preview.json()).toMatchObject({
    code: 0,
    data: { count: 2, options: [{ membershipId: next, name: '接任人' }] },
  });
  expect(candidates).toHaveBeenCalledWith(
    expect.objectContaining({
      operator: expect.objectContaining({ operation: 'handover.preview' }),
      purpose: 'OPEN',
      candidate_scope: 'ALLOW_SELF',
      store_ids: [shop],
      required_operations: expect.arrayContaining([
        'action.read',
        'action.plan.execute',
        'action.plan.progress',
        'handover.assignee.receive',
      ]),
    }),
    1,
  );
  const submit = () =>
    app.inject({
      url: path,
      method: 'POST',
      headers: headers('2'),
      payload: { ...scope, targetMembershipId: next, version: preview.json().data.version },
    });
  eligibility.mockResolvedValueOnce(new Map([[next, false]]));
  expect((await submit()).statusCode).toBe(409);
  expect(await db.actionItem.count({ where: { tenantId, assigneeMembershipId: old } })).toBe(2);
  eligibility.mockResolvedValue(new Map([[next, true]]));
  expect((await submit()).json()).toMatchObject({ code: 0, data: { transferred: 2 } });
  expect(eligibility).toHaveBeenCalledWith(
    expect.objectContaining({
      operator: expect.objectContaining({ operation: 'handover.submit' }),
      purpose: 'OPEN',
      candidate_scope: 'ALLOW_SELF',
      membership_ids: [next],
    }),
    1,
  );
  expect((await submit()).statusCode).toBe(409);
  expect(
    await db.actionItem.count({
      where: { tenantId, assigneeMembershipId: next, reviewerMembershipId: old },
    }),
  ).toBe(2);
  expect(await db.actionItemLog.count({ where: { tenantId, logType: 'TRANSFER' } })).toBe(2);
  expect((await get()).json().items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ membershipId: old, assigneeCount: 0, reviewerCount: 2 }),
      expect.objectContaining({ membershipId: next, assigneeCount: 2, reviewerCount: 0 }),
    ]),
  );
});

it('applies SELF to public, own and designated handovers before pagination, tag filtering, detail and acknowledgements', async () => {
  await load();
  await select();
  const tenantId = id.tenant_id;
  await seedShop(tenantId);
  const other = randomUUID(),
    account = randomUUID();
  await db.businessProfile.create({
    data: {
      tenantId,
      membershipId: other,
      accountId: account,
      nameSnapshot: '乙',
      accessStatus: 'ACTIVE',
    },
  });
  const { id: categoryId } = await db.tagCategory.findFirstOrThrow({
    where: { tenantId, workstream: 'A', code: 'HANDOVER' },
  });
  const { id: tagItemId } = await db.tagItem.findFirstOrThrow({ where: { tenantId, categoryId } });
  const add = async (own: boolean, target: boolean) => {
    const creatorMembershipId = own ? id.membership_id : other,
      creatorAccountId = own ? id.sub : account;
    const memo = await db.voiceMemo.create({
      data: {
        tenantId,
        storeId: shop,
        storeLifecycleSnapshot: 'REGULAR',
        creatorMembershipId,
        creatorAccountId,
        creatorNameSnapshot: '发布人',
        contentText: '交班',
        imageUrls: own ? [tenantId + '/MEMO/20270102/' + randomUUID()] : [],
        clientMsgId: randomUUID(),
        aiRoleId: role.role_id,
        aiGrantId: role.grant_id,
        aiOperation: 'memo.create',
        aiActorMembershipId: creatorMembershipId,
        aiActorAccountId: creatorAccountId,
        aiActorNameSnapshot: '发布人',
        ...(target && {
          handoverTargetMembershipId: id.membership_id,
          handoverTargetAccountId: id.sub,
          handoverTargetNameSnapshot: '甲',
        }),
      },
    });
    const card = await db.memoCard.create({
      data: {
        tenantId,
        categoryId,
        memoId: memo.id,
        riskLevel: 'NEUTRAL',
        summary: '事项',
        routingTarget: 'HANDOVER',
      },
    });
    await db.bizTagRelation.create({
      data: { tenantId, bizType: 'MEMO_CARD', bizId: card.id, tagItemId },
    });
    return card;
  };
  const own = await add(true, false),
    target = await add(false, true),
    hidden = await add(false, false);
  let self = true,
    read = true,
    ack = true;
  const original = call.getMockImplementation()!;
  call.mockImplementation(async (t, k, b) => {
    const restriction = self ? 'SELF' : 'NONE';
    if (k === 'resolveScope')
      return {
        ...(await original(t, k, b)),
        restriction,
        allowed: b.operation.startsWith('notification.')
          ? true
          : b.operation === 'memo.handover.read'
            ? read
            : b.operation === 'memo.handover.ack'
              ? ack
              : false,
      };
    if (k === 'checkAccess') {
      const operation_results = b.operations.map((operation: string) => ({
        operation,
        allowed: operation.startsWith('notification.')
          ? true
          : operation === 'memo.handover.read'
            ? read
            : operation === 'memo.handover.ack' && ack,
        restriction,
      }));
      return {
        authz_version: 4,
        org_authz_version: 1,
        operation_results,
        allowed: operation_results.every((r: { allowed: boolean }) => r.allowed),
      };
    }
    return original(t, k, b);
  });
  const get = (suffix = '') => app.inject({ url: '/api/v1/memos' + suffix, headers: headers('2') });
  const submit = (key: string) =>
    app.inject({
      url: '/api/v1/memo-cards/' + key + '/ack',
      method: 'POST',
      headers: headers('2'),
    });
  const notice = await db.notificationLog.create({
    data: {
      tenantId,
      membershipId: id.membership_id,
      accountId: id.sub,
      nameSnapshot: '甲',
      channel: 'IN_APP',
      scene: 'HANDOVER_ASSIGNED',
      bizType: 'MEMO_CARD',
      bizId: target.id,
      bizDate: new Date(),
      title: '接班',
      sendStatus: 'SENT',
      sentAt: new Date(),
    },
  });
  const inbox = () => app.inject({ url: '/api/v1/notifications', headers: headers('2') });
  expect((await inbox()).json()).toMatchObject({ code: 0, data: { unread_count: 1 } });
  const mark = await app.inject({
    method: 'POST',
    url: '/api/v1/notifications/' + notice.id + '/read',
    headers: headers('2'),
  });
  expect(mark.json()).toMatchObject({ code: 0 });
  expect(call).toHaveBeenCalledWith(
    tenantId,
    'checkAccess',
    expect.objectContaining({
      operations: ['notification.mark', 'notification.read'],
      store_ids: [shop],
    }),
  );
  expect((await inbox()).json().data.unread_count).toBe(0);
  const page = await get();
  expect(page.json()).toMatchObject({ code: 0, data: { items: expect.any(Array) } });
  expect(
    page
      .json()
      .data.items.map((r: { id: string }) => r.id)
      .sort(),
  ).toEqual([own.memoId, target.memoId].sort());
  expect((await get('?tag_item_id=' + tagItemId + '&limit=1')).json().data.items[0].id).not.toBe(
    hidden.memoId,
  );
  expect((await get('/' + hidden.memoId)).statusCode).not.toBe(200);
  expect((await submit(own.id)).statusCode).toBe(403);
  ack = false;
  expect((await submit(target.id)).statusCode).toBe(403);
  ack = true;
  read = false;
  expect((await submit(target.id)).statusCode).toBe(403);
  expect((await inbox()).json().data.items).toEqual([]);
  self = false;
  read = true;
  expect((await get()).json().data.items).toHaveLength(3);
  expect((await submit(hidden.id)).statusCode).toBe(403);
  expect((await submit(target.id)).json()).toMatchObject({ code: 0, data: { id: target.id } });
  expect(
    await db.memoCard.count({ where: { tenantId, handoverAckedByMembershipId: id.membership_id } }),
  ).toBe(1);
  call.mockImplementation(original);
  allowChecks();
  const detail = await get('/' + own.memoId);
  const url = new URL(detail.json().data.images[0].signed_url).pathname;
  const stream = jest
    .spyOn(app.get(OssService), 'stream')
    .mockImplementation(async () => Readable.from([Buffer.from('image')]));
  try {
    const download = () => app.inject({ url, headers: headers('2') });
    expect((await download()).statusCode).toBe(200);
    const checks = call.getMockImplementation()!;
    call.mockImplementation(async (t, k, b) =>
      k === 'resolveScope' && b.operation === 'memo.own.read'
        ? { ...(await original(t, k, b)), allowed: false }
        : checks(t, k, b),
    );
    expect((await download()).statusCode).toBe(403);
    expect(stream).toHaveBeenCalledTimes(1);
  } finally {
    stream.mockRestore();
  }
});

async function seedShop(tenantId: string, extra?: string) {
  const root = {
    kind: 'HQ',
    name: '总部',
    id: randomUUID(),
    status: 'ACTIVE',
    effective_status: 'ACTIVE',
    revision: 1,
  };
  const store = {
    ...root,
    kind: 'STORE',
    store_code: 'A',
    id: shop,
    parent_id: root.id,
    lifecycle_stage: 'REGULAR',
    planned_opening_date: null,
    actual_opening_date: null,
  };
  await syncDirectory(sync, tenantId, async () => ({
    org_directory_version: 1,
    org_authz_version: 1,
    items: [
      root,
      store,
      ...(extra ? [{ ...store, id: extra, store_code: 'B', name: '二店' }] : []),
    ],
  }));
}
it('rejects closing a newer view, and only replays the same close', async () => {
  await load();
  await select();
  const store = app.get(V2SessionStore);
  const ref = sessionRef(id.sid);
  await expect(store.close(id, { ref, version: '1' })).rejects.toMatchObject({
    reason: 'ROLE_CONTEXT_CHANGED',
  });
  await store.read(id, { ref, version: '2' });
  for (let i = 0; i < 2; i++)
    await expect(store.close(id, { ref, version: '2' })).resolves.toEqual({ closed: true });
  await expect(store.close(id, { ref, version: '1' })).rejects.toMatchObject({
    reason: 'ROLE_CONTEXT_CHANGED',
  });
});
it('rechecks the original binding for each AI round and current recipient duties before delivery without user sessions', async () => {
  await load();
  const tenantId = id.tenant_id,
    membershipId = id.membership_id,
    accountId = id.sub;
  await seedShop(tenantId);
  const memo = await db.voiceMemo.create({
    data: {
      tenantId,
      storeId: shop,
      storeLifecycleSnapshot: 'REGULAR',
      creatorMembershipId: membershipId,
      creatorAccountId: accountId,
      creatorNameSnapshot: '甲',
      contentText: '投诉',
      clientMsgId: randomUUID(),
      aiRoleId: role.role_id,
      aiGrantId: role.grant_id,
      aiOperation: 'memo.create',
      aiActorMembershipId: membershipId,
      aiActorAccountId: accountId,
      aiActorNameSnapshot: '甲',
    },
  });
  const config = new ConfigService({
    database: { url },
    IAM_SERVICE_ID: 'store-worker',
    IAM_AI_JOB_PURPOSE: 'AI',
    IAM_NOTIFY_JOB_PURPOSE: 'NOTIFY',
  });
  const worker = new PrismaService(config, app.get(RedisService));
  configureWorkerV2(worker, app.get(RuntimeV2), app.get(MemberDirectory), config);
  const ai = new AiAccess(worker, app.get(VerifiedPeople));
  verify.mockResolvedValue([
    {
      accountId,
      membershipId,
      displayName: '甲',
      membershipStatus: 'ACTIVE',
      accountStatus: 'ACTIVE',
      adminVersion: 1n,
      membershipVersion: 2n,
      productAdmin: false,
    },
  ]);
  const job = { tenantId, sourceId: memo.id, stream: 'A' as const, retryCount: 0, attempt: 0 };
  call.mockClear();
  const decision = (allowed: boolean) => ({
    allowed,
    max_age_seconds: 0,
    org_authz_version: 1,
    authz_version: 4,
    operation_results: [
      { operation: 'memo.create', allowed, restriction: allowed ? 'NONE' : 'DENY' },
    ],
  });
  call.mockResolvedValueOnce(decision(true)).mockResolvedValueOnce(decision(false));
  try {
    await requestContext.runForTenant(tenantId, async () => {
      const check = await ai.prepare(job, []);
      await worker.$transaction((tx) => ai.lock(tx, job, check));
      expect(call.mock.calls).toEqual([
        [
          tenantId,
          'checkJob',
          {
            job_purpose: 'AI',
            membership_id: membershipId,
            binding: role,
            operations: ['memo.create'],
            store_ids: [shop],
            purpose: 'NEW',
          },
        ],
      ]);
      await expect(ai.prepare(job, [])).rejects.toMatchObject({ reason: 'ACCESS_DENIED' });
      const category = await db.tagCategory.findFirstOrThrow({
        where: { tenantId, workstream: 'A', code: 'COMPLAINT' },
      });
      const card = await db.memoCard.create({
        data: {
          tenantId,
          categoryId: category.id,
          memoId: memo.id,
          riskLevel: 'FOOD_SAFETY_REDLINE',
          summary: '投诉',
          routingTarget: 'HANDOVER',
        },
      });
      const event = {
        membershipId,
        accountId,
        bizType: 'MEMO_CARD' as const,
        bizId: card.id,
        scene: 'FOOD_SAFETY_COMPLAINT' as const,
      };
      const time = new Date();
      for (const allowed of [true, false]) {
        eligibility.mockResolvedValueOnce(new Map([[membershipId, allowed]]));
        await prepareDelivery(worker, [event], time, 'IN_APP');
        const targets = await worker.$transaction(async (tx) => {
          await worker.lockTenantAuthz('share');
          return eligible(tx, [event], time);
        });
        expect(targets.has(event)).toBe(allowed);
      }
      expect(eligibility).toHaveBeenCalledTimes(2);
      expect(eligibility).toHaveBeenCalledWith(
        {
          job_purpose: 'NOTIFY',
          candidate_scope: 'EXCLUDE_SELF',
          purpose: 'OPEN',
          membership_ids: [membershipId],
          store_ids: [shop],
          required_operations: ['memo.managed.read', 'notification.read'],
        },
        1,
      );
    });
  } finally {
    await worker.onModuleDestroy();
  }
});

function allowChecks(restriction: 'SELF' | 'NONE' = 'NONE') {
  const original = call.getMockImplementation()!;
  call.mockImplementation(async (t, k, b) =>
    k === 'resolveScope'
      ? { ...(await original(t, k, b)), restriction }
      : k === 'checkAccess'
        ? {
            org_authz_version: 1,
            authz_version: 4,
            allowed: true,
            operation_results: b.operations.map((operation: string) => ({
              operation,
              allowed: true,
              restriction,
            })),
          }
        : original(t, k, b),
  );
}
it('revalidates the default assignee under NEW before a revision-controlled save', async () => {
  id = { ...id, client_type: 'WEB' };
  await load();
  await select();
  await seedShop(id.tenant_id);
  allowChecks();
  const membershipId = randomUUID(),
    accountId = randomUUID();
  const member = {
    membershipId,
    accountId,
    displayName: '人选',
    membershipVersion: 1n,
    adminVersion: 1n,
    membershipStatus: 'ACTIVE',
    accountStatus: 'ACTIVE',
    productAdmin: false,
  };
  candidates.mockResolvedValue({ items: [{ membership_id: membershipId, display_name: '人选' }] });
  verify.mockResolvedValue([member]);
  const path = '/api/v1/stores/' + shop + '/';
  const list = await app.inject({
    url: path + 'candidates?purpose=DEFAULT',
    headers: headers('2'),
  });
  expect(list.json()).toMatchObject({
    code: 0,
    data: { assignees: [{ membership_id: membershipId, name: '人选' }] },
  });
  expect(candidates).toHaveBeenCalledWith(
    expect.objectContaining({ purpose: 'NEW', candidate_scope: 'ALLOW_SELF', store_ids: [shop] }),
    1,
  );
  const save = () =>
    app.inject({
      method: 'PUT',
      url: path + 'defaults',
      headers: { ...headers('2'), 'if-match': '"0"' },
      payload: { assignee_membership_id: membershipId, reviewer_membership_id: null },
    });
  eligibility.mockResolvedValue(new Map([[membershipId, false]]));
  expect((await save()).statusCode).toBe(409);
  const where = { tenantId: id.tenant_id, storeId: shop };
  expect(await db.storeDefault.count({ where })).toBe(0);
  eligibility.mockResolvedValue(new Map([[membershipId, true]]));
  expect((await save()).json()).toMatchObject({ code: 0, data: { assignee_reason: 'OK' } });
  expect(await db.storeDefault.findFirst({ where })).toMatchObject({
    assigneeMembershipId: membershipId,
    assigneeNameSnapshot: '人选',
    revision: 1n,
  });
  expect((await save()).statusCode).toBe(409);
});
it('revalidates a voice stream and offline memo replay after store access changes', async () => {
  await load();
  await select();
  await seedShop(id.tenant_id);
  allowChecks();
  const gateway = app.get(VoiceAccess);
  const authorize = () =>
    requestContext.run({ requestId: randomUUID() }, () =>
      gateway.authorize('test', { headers: headers('2') } as unknown as FastifyRequest, {
        store: shop,
        stream: 'A',
        operation: 'memo.create',
      }),
    );
  await expect(authorize()).resolves.toMatchObject({ tenant: id.tenant_id });
  const publish = jest.spyOn(app.get(AiQueue), 'publish').mockResolvedValue(undefined);
  try {
    const payload = { store_id: shop, client_msg_id: randomUUID(), content_text: '离线记事' };
    const submit = () =>
      app.inject({ method: 'POST', url: '/api/v1/memos', headers: headers('2'), payload });
    for (let i = 0; i < 2; i++) expect((await submit()).json()).toMatchObject({ code: 0 });
    const original = call.getMockImplementation()!;
    call.mockImplementation(async (t, k, b) =>
      k === 'resolveScope' ? { ...(await original(t, k, b)), allowed: false } : original(t, k, b),
    );
    await expect(authorize()).rejects.toMatchObject({ reason: 'SCOPE_DENIED' });
    expect((await submit()).statusCode).toBe(403);
    payload.client_msg_id = randomUUID();
    expect((await submit()).statusCode).toBe(403);
    expect(await db.voiceMemo.count({ where: { tenantId: id.tenant_id } })).toBe(1);
    expect(publish).toHaveBeenCalledTimes(1);
  } finally {
    publish.mockRestore();
  }
});
it('filters a two-store SOP before paging and rechecks both stores on each export download', async () => {
  const tenantId = id.tenant_id,
    extra = randomUUID();
  items = [{ ...choice, can_use_tenant_view: true }];
  await load();
  await app.inject({
    method: 'PUT',
    url: me + '/context',
    headers: { ...headers(), 'idempotency-key': randomUUID() },
    payload: { ...role, view: { kind: 'TENANT' } },
  });
  await seedShop(tenantId, extra);
  allowChecks();
  const original = call.getMockImplementation()!;
  let included = [shop, extra];
  call.mockImplementation(async (t, k, b) =>
    k === 'resolveScope'
      ? { ...(await original(t, k, b)), store_ids: included }
      : original(t, k, b),
  );
  const category = await db.tagCategory.findFirstOrThrow({
    where: { tenantId, workstream: 'B', code: 'PEOPLE' },
    include: { items: true },
  });
  const base = {
    tenantId,
    storeId: shop,
    categoryId: category.id,
    sourceType: 'MANUAL' as const,
    riskLevel: 'NEUTRAL' as const,
    title: '跨店建议',
    description: '内容',
    creatorMembershipId: id.membership_id,
    creatorAccountId: id.sub,
    creatorNameSnapshot: '甲',
    assigneeMembershipId: id.membership_id,
    assigneeAccountId: id.sub,
    assigneeNameSnapshot: '甲',
    reviewerMembershipId: id.membership_id,
    reviewerAccountId: id.sub,
    reviewerNameSnapshot: '甲',
  };
  const sources: { biz_type: string; biz_id: string; store_id: string; occurred_at: string }[] = [];
  for (const storeId of included) {
    const task = await db.actionItem.create({
      data: {
        ...base,
        storeId,
        actionType: 'COMPLIANCE_FIX',
        createdAt: new Date(Date.UTC(2026, 1, 10) - sources.length * 1000),
      },
    });
    sources.push({
      biz_type: 'ACTION_ITEM',
      biz_id: task.id,
      store_id: storeId,
      occurred_at: task.createdAt.toISOString(),
    });
  }
  const task = await db.actionItem.create({
    data: {
      ...base,
      actionType: 'SOP_SUGGESTION',
      sopSnapshot: {
        sources,
        store_count: 2,
        hit_count: 2,
        from: sources[1].occurred_at,
        to: sources[0].occurred_at,
        tags: [{ id: category.items[0].id, name: category.items[0].name }],
      },
    },
  });
  await db.actionItem.updateMany({
    where: { tenantId, id: { in: sources.map((s) => s.biz_id) } },
    data: { promotedSopId: task.id },
  });
  const exportFile = () =>
    app.inject({
      method: 'POST',
      url: '/api/v1/sop/export',
      headers: headers('2'),
      payload: { format: 'XLSX', action_ids: [task.id] },
    });
  const list = () => app.inject({ url: '/api/v1/sop/suggestions?limit=1', headers: headers('2') });
  const upload = jest
    .spyOn(app.get(SopFiles), 'upload')
    .mockResolvedValue(tenantId + '/sop-exports/' + randomUUID() + '.xlsx');
  const stream = jest
    .spyOn(app.get(OssService), 'stream')
    .mockImplementation(async () => Readable.from([Buffer.from('test')]));
  try {
    expect((await list()).json()).toMatchObject({ code: 0, data: { items: [{ id: task.id }] } });
    const response = await exportFile();
    expect(response.json()).toMatchObject({ code: 0 });
    const url = new URL(response.json().data.download_url).pathname;
    const download = () => app.inject({ url, headers: headers('2') });
    expect((await download()).statusCode).toBe(200);
    included = [shop];
    expect((await list()).json()).toMatchObject({
      code: 0,
      data: { items: [], next_cursor: null },
    });
    expect((await exportFile()).statusCode).toBe(403);
    expect((await download()).statusCode).toBe(403);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(stream).toHaveBeenCalledTimes(1);
  } finally {
    stream.mockRestore();
    upload.mockRestore();
  }
});
it('moves the SELF execution relation on a single transfer and keeps independent reviewer rights', async () => {
  await load();
  await select();
  await seedShop(id.tenant_id);
  allowChecks('SELF');
  const tenantId = id.tenant_id,
    membershipId = randomUUID(),
    accountId = randomUUID();
  const member = {
    membershipId,
    accountId,
    displayName: '乙',
    membershipVersion: 2n,
    adminVersion: 1n,
    membershipStatus: 'ACTIVE',
    accountStatus: 'ACTIVE',
    productAdmin: false,
  };
  verify.mockResolvedValue([member]);
  eligibility.mockResolvedValue(new Map([[membershipId, true]]));
  const category = await db.tagCategory.findFirstOrThrow({
    where: { tenantId, workstream: 'B', code: 'PEOPLE' },
  });
  const task = await db.actionItem.create({
    data: {
      tenantId,
      storeId: shop,
      categoryId: category.id,
      actionType: 'COMPLIANCE_FIX',
      sourceType: 'MANUAL',
      riskLevel: 'NEUTRAL',
      title: '指派',
      description: '检查',
      creatorMembershipId: id.membership_id,
      creatorAccountId: id.sub,
      creatorNameSnapshot: '甲',
      assigneeMembershipId: id.membership_id,
      assigneeAccountId: id.sub,
      assigneeNameSnapshot: '甲',
      reviewerMembershipId: id.membership_id,
      reviewerAccountId: id.sub,
      reviewerNameSnapshot: '甲',
    },
  });
  const url = '/api/v1/actions/' + task.id;
  const ops = async () =>
    (await app.inject({ url, headers: headers('2') })).json().data.allowed_operations;
  expect(await ops()).toContain('action.rectify.execute');
  const result = await app.inject({
    method: 'POST',
    url: url + '/transfer',
    headers: headers('2'),
    payload: {
      version: String(task.revision),
      assignee_membership_id: membershipId,
      content_text: '调班接手',
    },
  });
  expect(result.json()).toMatchObject({ code: 0 });
  expect(eligibility).toHaveBeenCalledWith(
    expect.objectContaining({
      candidate_scope: 'ALLOW_SELF',
      required_operations: ['action.read', 'action.rectify.execute'],
      membership_ids: [membershipId],
      store_ids: [shop],
    }),
    1,
  );
  expect(await ops()).not.toContain('action.rectify.execute');
  expect(await ops()).toContain('action.transfer');
  expect(
    (
      await app.inject({
        method: 'POST',
        url: url + '/submit-verify',
        headers: headers('2'),
        payload: {
          content_text: '处理',
          image_urls: [tenantId + '/ACTION/20270102/' + randomUUID()],
        },
      })
    ).statusCode,
  ).toBe(403);
  id = { ...actor(), tenant_id: tenantId, membership_id: membershipId, sub: accountId };
  await load();
  await select();
  expect(await ops()).toContain('action.rectify.execute');
  expect(await db.actionItemLog.count({ where: { tenantId, actionItemId: task.id } })).toBe(1);
});
