const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { ConfigModule, ConfigService } = require('@nestjs/config');
const { Test } = require('@nestjs/testing');
const { PrismaClient, Prisma } = require('@prisma/client');
const { adapterV2, IsolatedRoutes } = require('../../../dist/main-v2');
const { directorySource, syncDirectory } = require('../../../dist/infra/prisma/directory-sync');
const { RuntimeV2 } = require('../../../dist/infra/base-platform/runtime-v2');
const { storeSet } = require('../../../dist/infra/prisma/v2-scope');
const { IamService } = require('../../../dist/modules/auth/iam.service');
const { requestContext } = require('../../../dist/common/context/request-context');
const { MemberDirectory } = require('../../../dist/modules/members/member-directory');

// 管理端真实令牌。原任职仍有复核关系，只转移执行职责。
async function openHandover(x, db, request, select) {
  const headers = await select(x.webToken, x.local, { kind: 'STORE', id: x.a });
  const list = async () =>
    request(
      x.webToken,
      'GET',
      '/api/v2/work/members?keyword=' + encodeURIComponent('历史姓名'),
      headers,
    );
  const before = await list();
  assert.equal(before.items.length, 1);
  const [person] = before.items;
  assert.equal(person.membershipId, x.manager);
  assert.equal(person.assigneeCount, 1);
  assert.equal(person.reviewerCount, 1);
  assert.equal('roles' in person, false);
  const path = '/api/v1/work/handover';
  const scope = { storeId: x.a, sourceMembershipId: x.manager, kind: 'ASSIGNEE' };
  const preview = await request(
    x.webToken,
    'GET',
    path + '?' + new URLSearchParams(scope),
    headers,
  );
  assert.ok(preview.data.options.some((m) => m.membershipId === x.member));
  const payload = { ...scope, targetMembershipId: x.member, version: preview.data.version };
  const result = await request(x.webToken, 'POST', path, headers, payload);
  assert.equal(result.data.transferred, 1);
  await request(x.webToken, 'POST', path, headers, payload, 409);
  const row = await db.actionItem.findFirstOrThrow({ where: { tenantId: x.tenant, storeId: x.a } });
  assert.equal(row.reviewerMembershipId, x.manager);
  assert.equal(row.assigneeMembershipId, x.member);
  assert.equal(
    await db.actionItemLog.count({
      where: { tenantId: x.tenant, actionItemId: row.id, logType: 'TRANSFER' },
    }),
    1,
  );
  console.log('JOINT disabled store OPEN handover and audit');
}

async function main() {
  const env = process.env;
  assert.match(
    env.DATABASE_URL,
    /^postgresql:\/\/rbac_runtime:[a-f0-9]+@127\.0\.0\.1:\d+\/store_v2_test$/,
  );
  assert.equal(
    env.DIRECTORY_TEST_URL,
    env.DATABASE_URL.replace('rbac_runtime', 'store_directory_sync'),
  );
  const x = JSON.parse(readFileSync(0, 'utf8'));
  const url = 'https://127.0.0.1:' + x.port;
  const path = (name) => join(env.JOINT_TMP, name);
  const config = {
    DATABASE_URL: env.DATABASE_URL,
    database: { url: env.DATABASE_URL },
    redis: { host: '127.0.0.1', port: x.redisPort, db: 1023, keyPrefix: 'store_v2:joint:' },
    BASE_PLATFORM_MODE: 'http',
    IAM_SERVICE_ID: 'store-api',
    IAM_PRODUCT_CODE: 'FORM',
    IAM_PRODUCT_ID: x.product,
    IAM_ISSUER: 'https://iam.test',
    IAM_JWKS_URL: url + '/.well-known/jwks.json',
    IAM_TIMEOUT_MS: 5000,
    IAM_REDIS_URL: '',
    IAM_MEMBERS_URL: url,
    IAM_MEMBERS_CERT: path('api.crt'),
    IAM_MEMBERS_KEY: path('api.key'),
    IAM_MEMBERS_CA: path('ca.crt'),
    IAM_DIRECTORY_URL: url,
    IAM_DIRECTORY_CERT: path('directory.crt'),
    IAM_DIRECTORY_KEY: path('directory.key'),
    IAM_DIRECTORY_CA: path('ca.crt'),
    BFF_CLIENT_ID: x.web,
    IAM_MINI_CLIENT_ID: x.mini,
    BFF_ORIGIN: 'https://store.test',
  };
  const sync = new PrismaClient({ datasourceUrl: env.DIRECTORY_TEST_URL });
  const db = new PrismaClient({ datasourceUrl: env.DATABASE_URL });
  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => config] }),
      IsolatedRoutes,
    ],
  }).compile();
  const app = module.createNestApplication(adapterV2(), { bodyParser: false });
  try {
    await app.init();
    const cfg = app.get(ConfigService);
    const source = directorySource(cfg);
    const delta = await syncDirectory(sync, x.tenant, source);
    console.log('JOINT sync', x.stage, delta.rows);
    assert.equal(
      delta.rows,
      { 10: 14, 10000: 9990, rename: 1, move: 1, open: 1, revoked: 0 }[x.stage],
    );
    const [store] =
      await db.$queryRaw`SELECT address, planned_opening_date FROM stores WHERE tenant_id=${x.tenant} AND store_id=${x.b}::uuid`;
    assert.equal(store.address, x.stage === 'rename' ? '新地址' : null);
    assert.equal(
      store.planned_opening_date?.toISOString().slice(0, 10) ?? null,
      x.stage === 'rename' ? '2027-01-01' : null,
    );
    // V2 实库中不存在本地授权表。
    const [rights] = await db.$queryRaw`SELECT count(*)::int as access FROM pg_class
      WHERE relnamespace='public'::regnamespace AND relname IN
        ('regions','role_definitions','permission_definitions','role_permissions','grant_scopes','member_grants','delegated_roles','delegated_permissions')
        `;
    assert.equal(rights.access, 0);
    const runtime = app.get(RuntimeV2);
    const original = runtime.call.bind(runtime);
    const counts = {};
    let lastScope;
    runtime.call = async (tenant, route, body) => {
      counts[route] = (counts[route] ?? 0) + 1;
      const result = await original(tenant, route, body);
      if (route === 'resolveScope') lastScope = storeSet(tenant, result, body.purpose);
      return result;
    };
    const iam = app.get(IamService);
    const identity = await iam.authenticate(x.jwt);
    assert.equal(identity.membership_id, x.manager);
    console.log('JOINT signed JWT and auth-state');
    async function request(token, method, url, extra = {}, payload, status = 200) {
      const res = await app.inject({
        method,
        url,
        headers: { authorization: 'Bearer ' + token, ...extra },
        payload,
      });
      if (res.statusCode !== status) {
        const err = res.json();
        throw new Error(
          [method, url, res.statusCode, err.code, err.details?.reason, err.data?.reason].join(' '),
        );
      }
      return res.json();
    }
    const me = '/api/v2/me';
    async function select(token, binding, view) {
      const profile = await request(token, 'GET', me);
      if (profile.access === 'READY')
        return {
          'x-session-ref': profile.session_ref,
          'x-context-version': profile.context_version,
        };
      assert.equal(profile.access, token === x.invited ? 'SELECT_VIEW' : 'SELECT_ROLE');
      const headers = {
        'x-session-ref': profile.session_ref,
        'x-context-version': profile.context_version,
      };
      const next = await request(
        token,
        'PUT',
        me + '/context',
        { ...headers, 'idempotency-key': randomUUID() },
        { ...binding, view },
      );
      assert.equal(next.access, 'READY');
      return { ...headers, 'x-context-version': next.context_version };
    }
    let headers = await select(x.jwt, x.binding, { kind: 'ORG', id: x.west });
    if (x.stage !== 'revoked') await select(x.invited, x.target, { kind: 'STORE', id: x.b });
    assert.equal(
      await db.invitationReceipt.count({ where: { tenantId: x.tenant, membershipId: x.member } }),
      1,
    );
    console.log('JOINT invitation receipt, role and view');
    const options = (id) => '/api/v1/stores/' + id + '/handover-options';
    if (x.stage === '10') {
      const second = await request(x.other, 'GET', me);
      assert.equal(second.tenant_id, x.otherTenant);
      assert.equal(second.access, 'NONE');
      assert.notEqual(second.membership_id, identity.membership_id);
      const [summary] = await db.$queryRaw`SELECT count(DISTINCT s.lifecycle_stage)::int AS stages,
        count(*) FILTER (WHERE n.name='同名店')::int AS duplicates FROM stores s JOIN org_nodes n
        ON n.tenant_id=s.tenant_id AND n.id=s.store_id WHERE s.tenant_id=${x.tenant}`;
      assert.deepEqual(summary, { stages: 3, duplicates: 2 });
      const change = async (binding, view) => {
        const result = await request(
          x.jwt,
          'PUT',
          me + '/context',
          { ...headers, 'idempotency-key': randomUUID() },
          { ...binding, view },
        );
        return { ...headers, 'x-context-version': result.context_version };
      };
      const originalHeaders = headers;
      headers = await change(x.local, { kind: 'STORE', id: x.a });
      await request(x.jwt, 'GET', options(x.b), headers, undefined, 403);
      headers = await change(x.binding, { kind: 'ORG', id: x.west });
      await request(
        x.jwt,
        'POST',
        '/api/v1/memos',
        originalHeaders,
        { client_msg_id: randomUUID(), store_id: x.b, content_text: '旧表单' },
        409,
      );
      console.log('JOINT tenant isolation and A-B-A');
      for (const url of [
        '/api/v1/roles',
        '/api/v1/grants',
        '/api/v1/regions',
        '/api/v1/stores',
        '/api/v1/members',
      ]) {
        await request(x.jwt, 'POST', url, headers, {}, 404);
      }
    }
    const memos = '/api/v1/memos';
    if (x.stage === '10') {
      const payload = {
        client_msg_id: randomUUID(),
        content_text: '交班事项',
        store_id: x.b,
        handover_target_membership_id: x.member,
      };
      for (let i = 0; i < 2; i++)
        assert.equal((await request(x.jwt, 'POST', memos, headers, payload)).code, 0);
      console.log('JOINT assigned handover replay');
    }
    const snapshot = await db.voiceMemo.findFirstOrThrow({ where: { tenantId: x.tenant } });
    assert.equal(await db.voiceMemo.count({ where: { tenantId: x.tenant } }), 1);
    assert.equal(snapshot.handoverTargetMembershipId, x.member);
    assert.equal(snapshot.aiGrantId, x.binding.grant_id);
    assert.equal(snapshot.storeId, x.b);
    assert.equal(snapshot.storeLifecycleSnapshot, 'REGULAR');
    if (x.stage === '10') {
      const category = await db.tagCategory.findFirstOrThrow({
        where: { tenantId: x.tenant, workstream: 'B', code: 'PEOPLE' },
      });
      await db.actionItem.create({
        data: {
          tenantId: x.tenant,
          storeId: x.a,
          categoryId: category.id,
          actionType: 'COMPLIANCE_FIX',
          sourceType: 'MANUAL',
          riskLevel: 'NEUTRAL',
          title: '检查',
          description: '工作交接',
          creatorMembershipId: x.manager,
          creatorAccountId: identity.sub,
          creatorNameSnapshot: '甲',
          assigneeMembershipId: x.manager,
          assigneeAccountId: identity.sub,
          assigneeNameSnapshot: '历史姓名',
          reviewerMembershipId: x.manager,
          reviewerAccountId: identity.sub,
          reviewerNameSnapshot: '甲',
        },
      });
    }
    if (x.stage === 'open') {
      await openHandover(x, db, request, select);
      console.log('JOINT completed open');
      return;
    }
    if (x.stage === 'move' || x.stage === 'revoked') {
      await request(x.jwt, 'GET', options(x.b), headers, undefined, 403);
      assert.deepEqual((await request(x.jwt, 'GET', memos, headers)).data.items, []);
      await request(
        x.jwt,
        'POST',
        memos,
        headers,
        { client_msg_id: randomUUID(), content_text: '调店后补录', store_id: x.b },
        403,
      );
      assert.equal(await db.voiceMemo.count({ where: { tenantId: x.tenant } }), 1);

      if (x.stage === 'revoked') {
        await request(x.invited, 'GET', me, {}, undefined, 403);
      }
      console.log('JOINT completed ' + x.stage);
      return;
    }
    const result = await request(x.jwt, 'GET', options(x.b), headers);
    assert.equal(
      result.data.some((row) => row.membership_id === x.member),
      true,
    );
    await request(x.jwt, 'GET', options(x.a), headers, undefined, 403);
    console.log('JOINT candidate eligibility and scope');
    const worker = new RuntimeV2(
      new ConfigService({
        ...config,
        IAM_SERVICE_ID: 'store-worker',
        IAM_MEMBERS_CERT: path('worker.crt'),
        IAM_MEMBERS_KEY: path('worker.key'),
      }),
    );
    const decision = await worker.call(x.tenant, 'checkJob', {
      membership_id: x.member,
      job_purpose: 'AI',
      binding: x.target,
      operations: ['memo.create'],
      store_ids: [x.b],
      purpose: 'NEW',
    });
    assert.equal(decision.allowed, true);
    const directory = new MemberDirectory(cfg, worker);
    const check = await requestContext.runForTenant(x.tenant, () =>
      directory.eligibility(
        {
          job_purpose: 'NOTIFY',
          candidate_scope: 'ALLOW_SELF',
          required_operations: ['notification.read', 'memo.handover.read', 'memo.handover.ack'],
          purpose: 'OPEN',
          store_ids: [x.b],
          membership_ids: [x.member],
        },
        identity.org_authz_version,
      ),
    );
    assert.equal(check.get(x.member), true);
    console.log('JOINT worker credentials and permissions');
    if (x.stage === '10' || x.stage === '10000') {
      const times = [];
      for (const key in counts) counts[key] = 0;
      let bytes;
      for (let i = 0; i < 10; i++) {
        const start = performance.now();
        const current = await request(x.jwt, 'GET', me);
        const mid = performance.now();
        bytes = Buffer.byteLength(JSON.stringify(current));
        assert.ok(bytes < 1024);
        const list = await request(x.jwt, 'GET', '/api/v1/memos?limit=10', headers);
        assert.equal(list.code, 0);
        assert.equal(list.data.items[0].id, snapshot.id);
        times.push([mid - start, performance.now() - mid]);
      }
      const pct = (ix) =>
        [0.5, 0.95, 0.99].map(
          (q) =>
            +times
              .map((t) => t[ix])
              .sort((a, b) => a - b)
              [Math.ceil(q * times.length) - 1].toFixed(1),
        );
      console.log(
        'JOINT sample',
        JSON.stringify({ stores: x.stage, bytes, me: pct(0), list: pct(1), counts }),
      );
      assert.equal(counts.filterStores ?? 0, 0);
      assert.equal(counts.resolveScope, 10);
      assert.equal(counts.readAuthState, 20);
      const [explain] = await db.$queryRaw(
        Prisma.sql`EXPLAIN (ANALYZE, FORMAT JSON) ${lastScope.stores}`,
      );
      const plan = explain['QUERY PLAN'][0].Plan;
      assert.equal(plan['Actual Rows'], Number(x.stage));
      const nodes = new Set();
      function walk(p) {
        nodes.add(p['Node Type']);
        p.Plans?.forEach(walk);
      }
      walk(plan);
      assert.ok(nodes.has('Recursive Union'));
      console.log('JOINT plan', plan['Actual Rows'], Array.from(nodes).join(','));
    }
    console.log('JOINT completed ' + x.stage);
  } finally {
    await app.close();
    await db.$disconnect();
    await sync.$disconnect();
  }
}
main().catch((err) => {
  console.error(
    'JOINT failed',
    err.name,
    err.reason ?? err.message,
    err.stack?.split('\n').slice(1, 4).join(' '),
  );
  process.exitCode = 1;
});
